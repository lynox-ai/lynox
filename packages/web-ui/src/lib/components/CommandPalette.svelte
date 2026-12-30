<script lang="ts">
	import { goto } from '$app/navigation';
	import { newChat } from '../stores/chat.svelte.js';
	import { t } from '../i18n.svelte.js';
	import { onMount, onDestroy } from 'svelte';
	import { getApiBase } from '../config.svelte.js';
	import { keepSettingsItem } from '../utils/billing-tier.js';
	import Icon from '../primitives/Icon.svelte';
	import { Z_ABOVE_TOAST } from '../utils/layers.js';
	import { getApprovalsEnabled } from '../stores/approvals.svelte.js';
	import { isMandateSession, viewerNote } from '../stores/settings-viewer.svelte.js';

	interface PaletteItem {
		id: string;
		label: string;
		group: string;
		action: () => void;
		keywords?: string;
		// PRD-IA-V2 P3-PR-I — mirror SettingsIndex.svelte:keepItem() so palette
		// hides tier-inappropriate routes. `selfHostOnly` is hidden on Managed,
		// `managedOnly` is hidden on Self-Host. Default-null probe (see below)
		// keeps both kinds hidden until /api/config confirms — same flash-free
		// pattern SettingsIndex uses.
		selfHostOnly?: boolean;
		managedOnly?: boolean;
		/** Shown only while the approval queue is on (its nav item shows then too). */
		approvalsOnly?: boolean;
		/** Hidden from a mandate's session, as in SettingsIndex (ux U-104). */
		ownerOnly?: boolean;
	}

	let open = $state(false);
	let query = $state('');
	let selectedIdx = $state(0);
	let inputEl = $state<HTMLInputElement | null>(null);

	// `null` = not yet probed. We deliberately DO NOT default to `false` —
	// mirror of SettingsIndex.svelte:31 so the palette doesn't flash
	// tier-inappropriate entries during the ~300 ms before /api/config replies.
	let managed = $state<boolean | null>(null);

	$effect(() => {
		const noteViewer = viewerNote();
		fetch(`${getApiBase()}/config`)
			.then(r => r.json())
			.then((data: Record<string, unknown>) => { managed = !!data['managed']; noteViewer(data); })
			.catch(() => { managed = false; });
	});

	const items: PaletteItem[] = [
		{ id: 'new-chat', label: t('cmd.new_chat'), group: t('cmd.actions'), action: () => { newChat(); void goto('/app'); /* a navigation; nothing to report if a later one supersedes it */ }, keywords: 'new chat neu' },
		{ id: 'nav-chat', label: t('nav.chat'), group: t('cmd.nav'), action: () => goto('/app'), keywords: 'chat home' },
		// PRD-IA-V2 P2-PR-E: Activity has its own root since P2-PR-A. Position
		// matches Desktop-Sidebar (after Chat/Inbox, before Hub) so palette
		// search aligns with the nav-rail. Inbox is feature-flag gated and
		// intentionally has no palette entry today — added when the flag GAs.
		{ id: 'nav-approvals', label: t('nav.approvals'), group: t('cmd.nav'), action: () => goto('/app/approvals'), keywords: 'approvals freigabe freigeben warten wartet mails senden queue warteschlange', approvalsOnly: true },
		{ id: 'nav-activity', label: t('nav.activity'), group: t('cmd.nav'), action: () => goto('/app/activity'), keywords: 'activity aktivität cost kosten history runs verbrauch usage' },
		{ id: 'nav-automation', label: t('nav.automation'), group: t('cmd.nav'), action: () => goto('/app/hub'), keywords: 'workflows pipelines automation dag abläufe tasks aufgaben hub' },
		{ id: 'nav-intelligence', label: t('nav.intelligence'), group: t('cmd.nav'), action: () => goto('/app/intelligence'), keywords: 'intelligence dashboards reports knowledge memory wissen graph insights kpi contacts kontakte crm' },
		{ id: 'nav-artifacts', label: t('nav.artifacts'), group: t('cmd.nav'), action: () => goto('/app/artifacts'), keywords: 'artifacts dashboards diagrams files galerie' },
		{ id: 'nav-settings', label: t('nav.settings'), group: t('cmd.nav'), action: () => goto('/app/settings'), keywords: 'settings einstellungen config' },
		// IA reorg (D2) — 3rd-party API keys are low-frequency config; their home
		// is Settings. Palette lands directly on the Settings route (skips the
		// `?section=keys` redirect bounce).
		{ id: 'nav-keys', label: t('settings.keys'), group: t('cmd.nav'), action: () => goto('/app/settings/llm/keys'), keywords: 'keys api schluessel settings einstellungen', ownerOnly: true },
		{ id: 'nav-search-terms', label: t('settings.search_terms'), group: t('cmd.nav'), action: () => goto('/app/settings/search-terms'), keywords: 'search terms suchbegriffe keywords dataforseo country land language sprache settings einstellungen' },
		// PRD-IA-V2 P3-PR-A2 — `settings.integrations` retired in favour of
		// `settings.channels`. Keywords still include the old "integrations"
		// term so muscle-memory queries still hit the right command.
		{ id: 'nav-channels', label: t('settings.channels'), group: t('cmd.nav'), action: () => goto('/app/settings/channels'), keywords: 'channels integrations google mail email imap smtp push notifications search searxng' },
		// PRD-IA-V2 P1-PR-A2 — /app/settings/config was deleted; target the
		// LLM-page (Provider + Model + Advanced + Memory). Phase-3 splits this
		// further into /llm/advanced, /llm/memory, /workspace/limits, etc.
		{ id: 'nav-config', label: t('settings.config'), group: t('cmd.nav'), action: () => goto('/app/settings/llm'), keywords: 'config model effort thinking budget backup provider llm' },

		// PRD-IA-V2 P3-PR-C — LLM sub-pages split out from the LLMSettings root.
		// Reuse the existing `llm.subnav.*` keys (i18n.svelte.ts:339-344) — they
		// are the SSoT used in the LLM-page subnav tiles, so palette labels stay
		// in sync without dead-key duplication.
		{ id: 'nav-llm-advanced', label: t('llm.subnav.advanced.title'), group: t('cmd.nav'), action: () => goto('/app/settings/llm/advanced'), keywords: 'llm advanced erweitert effort thinking budget context window thoroughness gründlichkeit nachdenken kontextfenster experience erfahrung' },
		{ id: 'nav-llm-memory', label: t('llm.subnav.memory.title'), group: t('cmd.nav'), action: () => goto('/app/settings/llm/memory'), keywords: 'memory erinnerung learning lernen auto duration dauer agent-memory' },

		// PRD-IA-V2 P3-PR-A2 — Channel sub-routes (split from old
		// `/settings/integrations`). Reuse `settings.channels.*` keys to match
		// SettingsIndex tile labels.
		{ id: 'nav-channels-mail', label: t('settings.channels.mail'), group: t('cmd.nav'), action: () => goto('/app/settings/channels/mail'), keywords: 'mail email e-mail imap smtp postfach inbox accounts konten app-passwort' },
		// Inbox-Regeln live under the mail-channel route. Reuse the existing
		// `inbox.rules_title` key (i18n.svelte.ts:1422) — it's the page-title
		// SSoT and works as a search-friendly palette label too.
		{ id: 'nav-channels-mail-rules', label: t('inbox.rules_title'), group: t('cmd.nav'), action: () => goto('/app/settings/channels/mail/rules'), keywords: 'rules regeln inbox mail filter auto-archive newsletter' },
		{ id: 'nav-channels-google', label: t('settings.channels.google'), group: t('cmd.nav'), action: () => goto('/app/settings/channels/google'), keywords: 'google workspace gmail drive calendar sheets docs oauth' },
		{ id: 'nav-channels-notifications', label: t('settings.channels.notifications'), group: t('cmd.nav'), action: () => goto('/app/settings/channels/notifications'), keywords: 'push notifications benachrichtigungen browser quiet hours ruhezeiten mute stumm' },
		{ id: 'nav-channels-search', label: t('settings.channels.search'), group: t('cmd.nav'), action: () => goto('/app/settings/channels/search'), keywords: 'search suche websuche searxng duckduckgo' },

		// PRD-IA-V2 P3-PR-B — Workspace & System sub-pages (Self-Host only;
		// `keepItem()`-equivalent below filters these out on Managed). Reuses
		// `settings.workspace.*` keys — no new i18n needed.
		{ id: 'nav-workspace-backups', label: t('settings.workspace.backups'), group: t('cmd.nav'), action: () => goto('/app/settings/workspace/backups'), keywords: 'backups backup wiederherstellen restore workspace system', selfHostOnly: true },
		{ id: 'nav-workspace-security', label: t('settings.workspace.security'), group: t('cmd.nav'), action: () => goto('/app/settings/workspace/security'), keywords: 'security sicherheit vault schlüssel key engine token access workspace system', selfHostOnly: true, ownerOnly: true },
		{ id: 'nav-workspace-limits', label: t('settings.workspace.limits'), group: t('cmd.nav'), action: () => goto('/app/settings/workspace/limits'), keywords: 'limits caps spend ausgaben session day tag month monat http rate workspace system' },
		{ id: 'nav-workspace-updates', label: t('settings.workspace.updates'), group: t('cmd.nav'), action: () => goto('/app/settings/workspace/updates'), keywords: 'updates versions versionen upgrade engine startup workspace system', selfHostOnly: true },
		// IA reorg (M6): ToolToggles unified from two tier-split mounts
		// (workspace/privacy) into one all-tier route — a single palette entry
		// for every instance.
		{ id: 'nav-tools', label: t('tools.heading'), group: t('cmd.nav'), action: () => goto('/app/settings/policy-tools'), keywords: 'tools tool-berechtigungen permissions registry whitelist enable disable policy richtlinien' },
		// PRD-IA-V2 P3-PR-D — Voice settings moved under Privacy. Reuses
		// `voice.title` (i18n.svelte.ts:149) — SSoT for the page heading.
		{ id: 'nav-privacy-voice', label: t('voice.title'), group: t('cmd.nav'), action: () => goto('/app/settings/privacy/voice'), keywords: 'voice sprache stt tts speech text whisper mistral mikrofon mic' },

		// PRD-IA-V2 P3-PR-F — Mobile Access (QR-code PWA install) under Account.
		// SettingsIndex hides this on mobile/PWA via `hideOnMobile`, but the
		// palette is desktop-first (Cmd+K) so we surface it unconditionally —
		// a user on desktop searching "mobile" should always find it.
		{ id: 'nav-account-mobile', label: t('settings.account.mobile'), group: t('cmd.nav'), action: () => goto('/app/settings/account/mobile'), keywords: 'mobile pwa qr code install app phone telefon' },
	];

	// Tier visibility is the shared `keepSettingsItem` predicate — the same SSoT
	// SettingsIndex uses. Default-null pattern (hide both kinds until probed)
	// lives inside the helper, so the palette stays flash-free without
	// reimplementing the rule.
	const visibleItems = $derived(items.filter((i) => keepSettingsItem(i, managed) && (!i.approvalsOnly || getApprovalsEnabled()) && !(i.ownerOnly && isMandateSession())));

	const filtered = $derived(
		query.trim()
			? visibleItems.filter((item) => {
					const q = query.toLowerCase();
					return item.label.toLowerCase().includes(q) ||
						(item.keywords?.toLowerCase().includes(q) ?? false);
				})
			: visibleItems
	);

	function handleKeydown(e: KeyboardEvent) {
		if (e.key === 'ArrowDown') {
			e.preventDefault();
			selectedIdx = Math.min(selectedIdx + 1, filtered.length - 1);
		} else if (e.key === 'ArrowUp') {
			e.preventDefault();
			selectedIdx = Math.max(selectedIdx - 1, 0);
		} else if (e.key === 'Enter' && filtered[selectedIdx]) {
			e.preventDefault();
			execute(filtered[selectedIdx]!);
		} else if (e.key === 'Escape') {
			open = false;
		}
	}

	function execute(item: PaletteItem) {
		open = false;
		query = '';
		item.action();
	}

	/** A modal stands open: a dialog marked modal, or a dialog inside a window-wide overlay with a
	 *  layer of its own (the app's own root is window-wide too, but has none). The palette does not
	 *  open over one: a modal asks to be finished first, and navigation does not belong into a
	 *  decision or the entry of a secret. */
	function modalOpen(): boolean {
		if (document.querySelector('[aria-modal="true"]')) return true;
		for (const dialog of document.querySelectorAll('[role="dialog"]')) {
			const overlay = dialog.closest('.fixed.inset-0');
			if (overlay && getComputedStyle(overlay).zIndex !== 'auto') return true;
		}
		return false;
	}

	function handleGlobalKeydown(e: KeyboardEvent) {
		if ((e.metaKey || e.ctrlKey) && e.key === 'k') {
			e.preventDefault();
			if (!open && modalOpen()) return;
			open = !open;
			if (open) {
				query = '';
				selectedIdx = 0;
				requestAnimationFrame(() => inputEl?.focus());
			}
		}
	}

	onMount(() => {
		document.addEventListener('keydown', handleGlobalKeydown);
	});
	onDestroy(() => {
		document.removeEventListener('keydown', handleGlobalKeydown);
	});

	// A modal that comes up while the palette is open (a setup assistant, a vault prompt, a
	// takeover) closes it: the palette stands on a layer above every overlay, and it does not stay
	// over a modal any more than it opens over one. Watched only while it is open; a modal that was
	// drawn in the same update as the palette is caught by the first check, before any mutation.
	$effect(() => {
		if (!open) return;
		if (modalOpen()) {
			open = false;
			return;
		}
		const observer = new MutationObserver(() => {
			if (modalOpen()) open = false;
		});
		observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-modal', 'role', 'class', 'style'] });
		return () => observer.disconnect();
	});

	$effect(() => {
		if (filtered.length > 0 && selectedIdx >= filtered.length) {
			selectedIdx = 0;
		}
	});
</script>

{#if open}
	<!-- Backdrop. Both layers stand above a standing toast (see ToastContainer.svelte). -->
	<button class="fixed inset-0 {Z_ABOVE_TOAST} bg-bg-overlay/60" onclick={() => (open = false)} aria-label="Close"></button>

	<!-- Palette -->
	<div class="fixed inset-x-2 md:inset-x-4 {Z_ABOVE_TOAST} mx-auto max-w-lg rounded-[var(--radius-lg)] border border-border bg-bg shadow-2xl overflow-hidden" style="top: calc(1rem + env(safe-area-inset-top, 0px));">
		<!-- Input -->
		<div class="flex items-center gap-3 border-b border-border px-4 py-3">
			<Icon name="search" size="sm" class="text-text-subtle" />
			<input
				bind:this={inputEl}
				bind:value={query}
				onkeydown={handleKeydown}
				placeholder={t('cmd.placeholder')}
				aria-label={t('cmd.placeholder')}
				role="combobox"
				aria-autocomplete="list"
				aria-controls="cmd-listbox"
				aria-expanded={filtered.length > 0}
				aria-activedescendant={filtered[selectedIdx] ? `cmd-opt-${selectedIdx}` : undefined}
				class="flex-1 bg-transparent text-sm text-text outline-none placeholder:text-text-subtle"
			/>
			<kbd class="text-[10px] font-mono text-text-subtle bg-bg-muted px-1.5 py-0.5 rounded">ESC</kbd>
		</div>

		<!-- Results -->
		<!-- a11y (WCAG 4.1.2): ARIA 1.2 combobox/listbox pattern. The input is the
			 combobox; the role="listbox" below is its popup, rendered ONLY when
			 there are options (so the input's aria-expanded={filtered.length>0}
			 matches reality and the no-results text is not a stray non-option
			 child of the listbox). Each result is a role="option" with
			 tabindex=-1 (focus stays on the input; selection is conveyed via
			 aria-activedescendant). Group labels are role="presentation". -->
		<div class="max-h-72 overflow-y-auto py-2">
			{#if filtered.length === 0}
				<p class="px-4 py-3 text-sm text-text-subtle">{t('cmd.no_results')}</p>
			{:else}
				{@const groups = [...new Set(filtered.map((i) => i.group))]}
				<div role="listbox" id="cmd-listbox" aria-label={t('cmd.placeholder')}>
					{#each groups as group}
						<p role="presentation" class="px-4 pt-2 pb-1 text-[10px] font-mono uppercase tracking-widest text-text-subtle">{group}</p>
						{#each filtered.filter((i) => i.group === group) as item}
							{@const globalIdx = filtered.indexOf(item)}
							<button
								role="option"
								tabindex="-1"
								id={`cmd-opt-${globalIdx}`}
								aria-selected={globalIdx === selectedIdx}
								onclick={() => execute(item)}
								onmouseenter={() => (selectedIdx = globalIdx)}
								class="w-full px-4 py-2 text-sm text-left transition-colors
								{globalIdx === selectedIdx ? 'bg-accent/10 text-accent-text' : 'text-text-muted hover:text-text'}"
							>
								{item.label}
							</button>
						{/each}
					{/each}
				</div>
			{/if}
		</div>
	</div>
{/if}
