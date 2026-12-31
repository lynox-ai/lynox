<script lang="ts">
	import { goto } from '$app/navigation';
	import { getApiBase } from '../config.svelte.js';
	import { getLocale, t, tf } from '../i18n.svelte.js';
	import { ensureOk, loadFailedText } from '../load-failed.js';
	import { apiDeleteNotice, storeDeleteRefusalKey } from '../utils/api-delete-notice.js';
	import { loadManagedStatus, managedWayOut } from '../stores/integrations/managed.svelte.js';
	import { newChat, sendMessage } from '../stores/chat.svelte.js';
	import { sanitizeFramingField } from '../utils/chat-framing.js';
	import Icon from '../primitives/Icon.svelte';
	import PresetClientForm from './PresetClientForm.svelte';
	import MarkedLine from './MarkedLine.svelte';
	import MarkedValue from './MarkedValue.svelte';
	import { plainText, shownValue, shownWhole } from '../utils/plan-takeover.js';
	import { connectionLine, type ConnectionLine, type OAuthGrantView } from '../utils/oauth-connection.js';
	import { authChipLabel } from '../utils/api-auth-label.js';
	import { noticesByProfile, revocationView, type ProviderNotice } from '../utils/provider-revocation.js';
	import { connectHref } from '../oauth-connect-path.js';
	import { longDay, storeAccessShown, type StoreAccessEnd, type StoreAccessShown } from '../utils/store-access-end.js';
	import { placeholderParts } from '../utils/value-breaks.js';
	import WholeValue from './WholeValue.svelte';
	import HyphenGlue from './HyphenGlue.svelte';
	import { isMandateSession, isOwnerSession, loadSettingsViewer } from '../stores/settings-viewer.svelte.js';
	import ViewerUnavailableNotice from './settings-readonly/ViewerUnavailableNotice.svelte';
	import { isConsentDoor, type ConsentDoor } from '../contract/prompt.js';

	interface ApiEndpoint { method: string; path: string; description: string; }
	interface ApiProfile { id: string; name: string; base_url: string; description: string; /** Who set it up (`owner` or `mandate:<address>`). */ created_by?: string; auth?: { type: string; oauth?: { preset_id?: string } }; endpoints?: ApiEndpoint[]; guidelines?: string[]; oauth_grant?: OAuthGrantView & { state?: unknown; revoked_at?: unknown };
		/** Whether this reader's connect start goes through: a mandate's only for a profile it set up,
		 *  the owner's on every profile but one a person with access set up. */
		reader_may_connect?: boolean;
		/** Sent only to the person who set up an oauth2 profile: whether its client pair is still
		 *  withheld from them (the owner has not released it). */
		reader_client_withheld?: boolean;
		/** Only to the owner, on a profile a person with access set up: whether the owner's save would take it over. */
		owner_may_take_over?: boolean;
		/** A store whose access runs out soon, has, or whose refresh ended (`storeAccessEnd` in the engine). */
		store_access_ends?: StoreAccessEnd;
		/** The built-in provider the profile signs in through, by its display name; null for none (`builtInPresetOf`). */
		built_in_provider?: string | null;
		/** On a profile whose connect ends at the store exchange: why the engine would refuse that
		 *  connect after the sign-in whatever it carries (`storeConnectOff`), so the page offers none. */
		connect_off?: 'self_hosted' | 'switched_off';
		/** The host the owner released this connection for, in every run (`owner_clean_host` in the engine). */
		owner_clean_host?: string;
		/** Set when the owner adopted a connection a person with access set up: its token endpoint is theirs. */
		endpoint_from_mandate?: boolean; }

	// A connect the engine would refuse after the sign-in: a self-hosted instance, or the store exchange switched off.
	function connectOff(p: ApiProfile): boolean {
		return p.connect_off === 'self_hosted' || p.connect_off === 'switched_off';
	}
	// What stands where that connect would: why it is missing, and who can change it.
	function connectOffText(p: ApiProfile, step: 'first' | 'reconnect'): string {
		if (p.connect_off === 'self_hosted') return t('apis.connect_off_self_hosted');
		return t(step === 'first' ? 'apis.connect_off_first' : 'apis.connect_off_reconnect');
	}

	// A profile a person with access set up, in the owner's view: its name is that person's words.
	function setUpByMember(profile: ApiProfile): boolean {
		return isOwnerSession() && (profile.created_by ?? '').startsWith('mandate:');
	}

	// The hostname of a profile's web address, or '' when it is not one. Only http(s), and only the
	// characters a host name or an IPv6 literal is made of: an opaque host (`foo://…`) keeps case and
	// punctuation, and a special one still keeps quotes, so neither reaches the dialog. Length is
	// bounded, so the question after it stays in view.
	const HOST = /^(?:[a-z0-9-]{1,63}\.)*[a-z0-9-]{1,63}\.?$|^\[[0-9a-f:.]+\]$/;
	function hostOf(url: string): string {
		try {
			const u = new URL(url);
			if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
			return u.hostname.length <= 253 && HOST.test(u.hostname) ? u.hostname : '';
		} catch {
			return '';
		}
	}

	// Who connected the profile and with which provider account (`utils/oauth-connection.ts`). A
	// person's address and an account's label are someone else's values, set apart (`MarkedLine`).
	// The account goes in its own box, kept whole while it fits a line (U-391): `acme-store` does
	// not break at its hyphen.
	function connectionParts(line: ConnectionLine): { lead: string; account: string | null; after: string } {
		const who = line.by.kind === 'you' ? t('apis.connected_by_you')
			: line.by.kind === 'owner' ? t('apis.connected_by_owner')
			: tf('apis.connected_by', { who: shownValue(line.by.kind === 'helper' ? line.by.address : line.by.tag) });
		if (line.withheld || line.account === null) return { lead: `${who} · ${t(line.withheld ? 'apis.account_withheld' : 'apis.account_unknown')}`, account: null, after: '' };
		const parts = placeholderParts(tf('apis.account', { account: '{account}' }), '{account}');
		return { lead: `${who} · ${parts.before}`, account: shownValue(line.account), after: parts.after };
	}

	// A profile on a built-in provider gets its app credentials through its own form, not the chat.
	function onBuiltInProvider(p: ApiProfile): boolean {
		return p.auth?.type === 'oauth2' && typeof p.auth.oauth?.preset_id === 'string' && p.auth.oauth.preset_id !== '';
	}

	// Whether the revocation view of this profile shows its own reconnect link (the markup below).
	function viewLinks(view: ReturnType<typeof revocationView>): boolean {
		return view !== null && (view.kind === 'revoked' || view.kind === 'ended' || view.kind === 'connectedAgain' || (view.kind === 'reconnected' && view.avertable));
	}

	// Never connected: the first connect is still to make, unless a revocation view already offers
	// its own reconnect link, so the two never show together. An erasure past its hold shows no
	// link of its own, and the first connect is then the way back. Whether a grant is a connection
	// is the engine's answer (`connection`): a save records a grant for every new profile before
	// anyone connected it.
	function notYetConnected(p: ApiProfile): boolean {
		return onBuiltInProvider(p) && p.oauth_grant?.connection !== true
			&& !viewLinks(revocationView(p.oauth_grant, notices.get(p.id), now));
	}

	// A file the import of the earlier profiles waits on (`ApiStore.importWaitsOn`).
	interface ImportWait { file: string; reason: 'unread' | 'malformed' | 'not_a_profile' | 'invalid_id'; deleteId: string | null; }
	const WAIT_REASON: Record<ImportWait['reason'], string> = {
		unread: 'apis.import_waiting_unread',
		malformed: 'apis.import_waiting_malformed',
		not_a_profile: 'apis.import_waiting_not_a_profile',
		invalid_id: 'apis.import_waiting_invalid_id',
	};
	// What the engine's cleanup left in the profile directory (`ApiStore.flatFilesLeft`), owner only:
	// how many entries, the code it recorded, the entries by name (each as JSON text: a name can hold
	// anything) with why each stays, and whether the import still waits.
	interface FlatLeftEntry { name: string; reason: string; }
	interface FlatFilesLeft { count: number; code: string | null; entries: FlatLeftEntry[]; importOpen: boolean; }
	const FLAT_REASONS = new Set(['unreadable', 'not_json', 'not_a_profile', 'invalid_id', 'unknown_id', 'not_a_file', 'too_large', 'hardlink', 'changed', 'marker_unexpected', 'restore_lock', 'engine_replaced', 'no_store', 'state_unknown', 'delete_failed']);
	/** The entry's name as the engine sent it (JSON text), or the text itself when it is no JSON string. */
	function flatName(e: FlatLeftEntry): string {
		try {
			const n: unknown = JSON.parse(e.name);
			return typeof n === 'string' ? n : e.name;
		} catch {
			return e.name;
		}
	}

	let profiles = $state<ApiProfile[]>([]);
	let importWaiting = $state<ImportWait[]>([]);
	// The engine could not check at its start whether files wait at all; sent to the owner only.
	let importUndetermined = $state(false);
	let flatFilesLeft = $state<FlatFilesLeft | null>(null);
	let discarding = $state(false);
	// What the owner can do about it, by the way out the instance has; nothing until that is known.
	const undeterminedWayOut = $derived({ loading: null, failed: 'apis.import_undetermined_failed', managed: 'apis.import_undetermined_managed', self: 'apis.import_undetermined_self' }[managedWayOut()]);
	const importWaitingOn = $derived(importWaiting);
	// One of the notices above the list stands for the owner: connections may be stored that are not
	// in the list, so an empty one does not mean none was set up.
	const ownerImportNotice = $derived(isOwnerSession() && (importUndetermined || importWaiting.length > 0 || flatFilesLeft !== null));
	let loading = $state(true);
	let expanded = $state<string | null>(null);
	let deleting = $state<string | null>(null);
	let releasing = $state<string | null>(null);
	let error = $state('');
	// What the last delete left in the vault, one sentence per kind (see `apiDeleteNotice`).
	let left = $state<string[]>([]);
	// The pending erasures a provider's revocation started, by profile id. Owner-only: a mandate's
	// page gets a refusal and shows no notice; so does any other failure.
	let notices = $state<Map<string, ProviderNotice>>(new Map());
	// The time the notices are read against, moved on each minute: a hold or a deadline that passes
	// while the page is open takes the way out and the dates away without a reload.
	let now = $state(new Date());

	/**
	 * A store's access end on its row (U-391), before and after it, unless the revocation view says
	 * what to do instead (`revoked`, or `ended` for a refresh that ended). Beside any other view (an
	 * erasure that stands) the line shows too; its own "Reconnect" only where that view shows none.
	 */
	function accessLine(profile: ApiProfile): { access: StoreAccessShown; button: boolean } | null {
		const access = storeAccessShown(profile, now, getLocale());
		if (access === null) return null;
		const view = revocationView(profile.oauth_grant, notices.get(profile.id), now);
		if (view?.kind === 'revoked' || view?.kind === 'ended') return null;
		const viewButton = view?.kind === 'connectedAgain' || (view?.kind === 'reconnected' && view.avertable);
		return { access, button: !viewButton };
	}
	$effect(() => {
		const timer = setInterval(() => { now = new Date(); }, 60_000);
		return () => clearInterval(timer);
	});

	async function loadNotices() {
		try {
			const res = await fetch(`${getApiBase()}/connections/records`);
			notices = res.ok ? noticesByProfile(await res.json()) : new Map();
		} catch {
			notices = new Map();
		}
	}

	/** Reads the list and what the engine says about its import. Throws, with the page as it was, when there is no answer. */
	async function readProfiles(): Promise<void> {
		const res = await fetch(`${getApiBase()}/api-profiles`);
		ensureOk(res);
		const data = (await res.json()) as { profiles: ApiProfile[]; importWaiting?: ImportWait[]; importUndetermined?: boolean; flatFilesLeft?: FlatFilesLeft };
		profiles = data.profiles;
		importWaiting = data.importWaiting ?? [];
		importUndetermined = data.importUndetermined === true;
		const flat = data.flatFilesLeft;
		flatFilesLeft = flat !== undefined && flat !== null && typeof flat.count === 'number' && flat.count > 0 && Array.isArray(flat.entries) ? flat : null;
	}

	// The owner's discard of what is left in the profile directory: every entry goes, without lynox
	// reading it, once the directory holds the number of entries shown here. While the import still
	// waits, that includes profile files not imported yet, and the question says so.
	async function discardFlatFiles() {
		const flat = flatFilesLeft;
		if (flat === null) return;
		const ask = tf('apis.flat_discard_confirm', { count: String(flat.count) }) + (flat.importOpen ? ` ${t('apis.flat_discard_confirm_open')}` : '');
		if (!confirm(ask)) return;
		discarding = true;
		error = '';
		try {
			const res = await fetch(`${getApiBase()}/apis/flat-files/discard`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ count: flat.count }),
			});
			if (!res.ok) {
				const body = (await res.json().catch(() => null)) as { code?: unknown } | null;
				error = t(body?.code === 'count_changed' ? 'apis.flat_discard_count_changed'
					: body?.code === 'restore_lock' ? 'apis.flat_discard_restore_lock'
					: body?.code === 'not_a_file' ? 'apis.flat_discard_not_a_file'
					: body?.code === 'session_required' ? 'apis.flat_discard_session' : 'apis.flat_discard_failed');
			}
			await readProfiles().catch(() => undefined);
		} catch {
			error = t('apis.flat_discard_failed');
		}
		discarding = false;
	}

	async function loadProfiles() {
		loading = true;
		error = '';
		try {
			await readProfiles();
		} catch (e) {
			error = loadFailedText(e);
		}
		loading = false;
	}

	async function deleteProfile(profile: ApiProfile) {
		// Native confirm keeps the surface small; matches the rest of the
		// destructive-action UX in this app (HistoryView, ArtifactsView).
		// A native dialog cannot set a value apart: a name a person with access gave stays out of it.
		// The host of its address names it instead, when it is a plain host name (`hostOf`).
		const host = setUpByMember(profile) ? hostOf(profile.base_url) : '';
		const msg = !setUpByMember(profile) ? tf('apis.delete_confirm', { name: profile.name })
			: host !== '' ? tf('apis.delete_confirm_host', { host }) : t('apis.delete_confirm_unnamed');
		if (!confirm(msg)) return;
		deleting = profile.id;
		error = '';
		left = [];
		try {
			const res = await fetch(`${getApiBase()}/api-profiles/${encodeURIComponent(profile.id)}`, { method: 'DELETE' });
			if (!res.ok) {
				// An engine that started without engine.db refuses every delete, a start that could not look into
				// the profile directory that of a connection with a stored token, and a store connection is
				// not deleted here; each says so with a code.
				const body = (await res.json().catch(() => null)) as { code?: unknown } | null;
				error = t(body?.code === 'engine_less' ? 'apis.delete_engine_less'
					: body?.code === 'import_undetermined' ? 'apis.delete_undetermined'
					: body?.code === 'store_erasure_support' ? storeDeleteRefusalKey(managedWayOut()) : 'apis.delete_failed');
				// The engine started again since this page read its list: read it once more, so the notice
				// that says what to do stands beside the refusal, which stays whatever comes of the read.
				if (body?.code === 'import_undetermined') await readProfiles().catch(() => undefined);
				deleting = null;
				return;
			}
			left = apiDeleteNotice(await res.json().catch(() => null), tf);
			profiles = profiles.filter(p => p.id !== profile.id);
			if (expanded === profile.id) expanded = null;
		} catch {
			error = t('apis.delete_failed');
		}
		deleting = null;
	}

	// The owner releases a saved connection for all runs: reads from its host then count as the
	// owner's choice after outside content too. The owner's browser session only; never for a
	// connection a person with access set up. The host shown is sent along, so the engine releases
	// the address the owner saw.
	function releasable(p: ApiProfile): boolean {
		return isOwnerSession() && !setUpByMember(p) && p.endpoint_from_mandate !== true && releaseHost(p) !== '';
	}
	// The host as the engine stamps it: without a dot at the end.
	function releaseHost(p: ApiProfile): string {
		return hostOf(p.base_url).replace(/\.+$/, '');
	}
	function released(p: ApiProfile): boolean {
		return releaseHost(p) !== '' && p.owner_clean_host === releaseHost(p);
	}
	async function releaseForRuns(profile: ApiProfile): Promise<void> {
		const host = releaseHost(profile);
		if (host === '' || !confirm(tf('apis.release_confirm', { host }))) return;
		releasing = profile.id;
		error = '';
		try {
			const res = await fetch(`${getApiBase()}/api-profiles/${encodeURIComponent(profile.id)}/release`, {
				method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ expect: host }),
			});
			if (!res.ok) {
				const body = (await res.json().catch(() => null)) as { code?: unknown } | null;
				error = t(body?.code === 'host_changed' ? 'apis.release_host_changed' : 'apis.release_failed');
			} else {
				profiles = profiles.map((p) => p.id === profile.id ? { ...p, owner_clean_host: host } : p);
			}
		} catch {
			error = t('apis.release_failed');
		}
		releasing = null;
	}

	// API integrations are set up + managed by talking to the agent (api_setup,
	// with secrets collected out-of-band via ask_secret so they never enter the
	// chat) — not a bespoke form. "New API" opens a fresh chat to bootstrap one;
	// "Manage in chat" seeds the chat with the profile id so the agent can
	// api_setup view/update/delete it. The id is app-generated, but the name is
	// agent/user-authored so it passes through the client-side sanitiser.
	function createInChat(): void {
		newChat();
		void sendMessage(t('apis.create_in_chat_prompt'));
		void goto('/app');
	}

	function manageInChat(p: ApiProfile): void {
		newChat();
		const name = sanitizeFramingField(p.name);
		const id = sanitizeFramingField(p.id, 80);
		void sendMessage(`${t('apis.manage_in_chat_prompt')} ${name} (id: ${id}).`);
		void goto('/app');
	}

	// The plugin doors the owner lets be treated like other writes, one row each, with the way to take
	// one back. Set only at the door question in the chat; the server keeps the list and takes a row
	// back only in the owner's browser session. A mandate's session neither loads nor shows it.
	interface DoorAllow extends ConsentDoor { route: string }
	let doorAllows = $state<DoorAllow[]>([]);
	let doorsFailed = $state<string | null>(null);
	let doorRemoving = $state(false);

	async function loadDoors(): Promise<void> {
		try {
			const res = ensureOk(await fetch(`${getApiBase()}/plugin-door-allows`));
			const body = (await res.json()) as { allows?: unknown };
			const rows = Array.isArray(body.allows) ? body.allows : [];
			doorAllows = rows.flatMap((row: unknown) => {
				const r = row as Record<string, unknown> | null;
				return r !== null && isConsentDoor(r) && typeof r['route'] === 'string' ? [{ host: r.host, door: r.door, name: r.name, route: r['route'] }] : [];
			});
			doorsFailed = null;
		} catch (err: unknown) {
			doorsFailed = loadFailedText(err);
		}
	}

	async function removeDoor(allow: DoorAllow): Promise<void> {
		doorRemoving = true;
		let refused = false;
		try {
			const res = await fetch(`${getApiBase()}/plugin-door-allows/${encodeURIComponent(allow.host)}/${encodeURIComponent(allow.door)}/${encodeURIComponent(allow.name)}`, { method: 'DELETE' });
			// Gone already (404) is what was asked for; any other refusal keeps the row and says so.
			refused = !res.ok && res.status !== 404;
		} catch {
			refused = true;
		} finally {
			doorRemoving = false;
		}
		await loadDoors();
		if (refused) doorsFailed = t('apis.plugin_doors.not_removed');
	}

	$effect(() => { if (isOwnerSession()) void loadDoors(); /* catches and sets its error */ });

	$effect(() => { void loadProfiles(); /* catches and sets its error */ void loadNotices(); void loadSettingsViewer(); void loadManagedStatus(); /* never rejects; picks the sentence of a refused store delete */ });
</script>

<div class="p-6 max-w-4xl mx-auto">
	<ViewerUnavailableNotice />
	<div class="flex items-center justify-between mb-4">
		<h1 class="text-xl font-light tracking-tight">{t('apis.title')}</h1>
		<button onclick={createInChat} class="rounded-[var(--radius-sm)] bg-accent/10 px-3 py-1.5 text-sm text-accent-text hover:bg-accent/15">+ {t('apis.create_in_chat')}</button>
	</div>

	{#if isMandateSession()}
		<!-- A mandate's session: it sets up profiles in chat and connects its own, but
		     deleting a profile and entering a built-in provider's app credentials are the owner's. -->
		<p class="mb-4 border border-border rounded p-3 text-sm text-text-muted" data-testid="apis-owner-only">{t('apis.owner_only_notice')}</p>
	{/if}

	{#if error}
		<div class="rounded-[var(--radius-md)] bg-danger/10 border border-danger/20 px-4 py-3 text-sm text-danger mb-4">{error}</div>
	{/if}
	{#if importUndetermined && isOwnerSession()}
		<div class="rounded-[var(--radius-md)] border border-warning/30 bg-warning/10 px-4 py-3 text-sm text-warning mb-4 space-y-1" role="status" data-testid="api-import-undetermined">
			<p>{t('apis.import_undetermined')}</p>
			{#if undeterminedWayOut !== null}<p>{t(undeterminedWayOut)}</p>{/if}
		</div>
	{/if}
	{#if left.length > 0}
		<div class="rounded-[var(--radius-md)] border border-warning/30 bg-warning/10 px-4 py-3 text-sm text-warning mb-4 space-y-1" role="status" data-testid="api-delete-left">
			{#each left as line}<p>{line}</p>{/each}
		</div>
	{/if}

	<!-- Repairing or deleting the waiting files is the owner's; only the owner's session is asked to. -->
	{#if importWaitingOn.length > 0 && isOwnerSession()}
		<div class="rounded-[var(--radius-md)] border border-warning/30 bg-warning/10 px-4 py-3 text-sm text-warning mb-4 space-y-1" role="status" data-testid="api-import-waiting">
			<p>{t('apis.import_waiting')}</p>
			<ul class="list-disc pl-5 space-y-1">
				{#each importWaitingOn as w (w.file)}
					<li><span class="font-mono">{w.file}</span> {t(WAIT_REASON[w.reason] ?? 'apis.import_waiting_not_a_profile')}. {w.deleteId === null ? t('apis.import_waiting_by_hand') : tf('apis.import_waiting_delete', { id: w.deleteId })}</li>
				{/each}
			</ul>
		</div>
	{/if}

	<!-- What the cleanup left in the profile directory: the owner's to look at and to discard. -->
	{#if flatFilesLeft !== null && isOwnerSession()}
		<div class="rounded-[var(--radius-md)] border border-warning/30 bg-warning/10 px-4 py-3 text-sm text-warning mb-4 space-y-2" role="status" data-testid="api-import-flat-left">
			<!-- The folder itself is no folder: its own head, without the discard (the discard refuses it). -->
			{#if flatFilesLeft.code === 'not_a_file'}
				<p>{t('apis.flat_left_not_a_file')}</p>
			{:else}
				<p>{flatFilesLeft.count === 1 ? t('apis.flat_left_one') : tf('apis.flat_left', { count: String(flatFilesLeft.count) })}</p>
				<!-- A listed entry names a connection lynox does not store, and no import still waits to take it in. -->
				{#if !flatFilesLeft.importOpen && flatFilesLeft.entries.some((e) => e.reason === 'unknown_id')}<p data-testid="api-flat-missing-hint">{t('apis.flat_left_missing_hint')}</p>{/if}
			{/if}
			<!-- An entry kept for the lock reads "because of the lock above": the sentence stands whenever one is listed. -->
			{#if flatFilesLeft.code === 'restore_lock' || flatFilesLeft.entries.some((e) => e.reason === 'restore_lock')}<p data-testid="api-flat-lock">{t('apis.flat_left_restore_lock')}</p>{/if}
			{#if flatFilesLeft.code === 'too_many'}<p>{t('apis.flat_left_too_many')}</p>{/if}
			<ul class="list-disc pl-5 space-y-1">
				{#each flatFilesLeft.entries as e, i (i)}
					<li><span class="font-mono break-all">{flatName(e)}</span> {t(FLAT_REASONS.has(e.reason) ? `apis.flat_reason_${e.reason}` : 'apis.flat_reason_unreadable')}</li>
				{/each}
			</ul>
			{#if flatFilesLeft.count > flatFilesLeft.entries.length}<p>{tf('apis.flat_left_more', { count: String(flatFilesLeft.count - flatFilesLeft.entries.length) })}</p>{/if}
			{#if flatFilesLeft.code !== 'not_a_file'}
				<button type="button" class="rounded-[var(--radius-sm)] border border-warning/40 px-3 py-1 text-sm hover:bg-warning/15 disabled:opacity-50" disabled={discarding} onclick={discardFlatFiles} data-testid="api-flat-discard">{t('apis.flat_discard')}</button>
			{/if}
		</div>
	{/if}

	{#if loading}
		<p class="text-text-subtle text-sm">{t('common.loading')}</p>
	{:else if profiles.length === 0}
		{#if !ownerImportNotice}<p class="text-text-subtle text-sm">{t('apis.no_profiles')}</p>{/if}
	{:else}
		<div class="space-y-2">
			{#each profiles as profile}
				<div class="rounded-[var(--radius-md)] border border-border bg-bg-subtle overflow-hidden">
					<button onclick={() => expanded = expanded === profile.id ? null : profile.id}
						aria-expanded={expanded === profile.id}
						class="block w-full min-w-0 px-4 py-3 text-left hover:bg-bg-muted transition-colors">
						<!-- The row wraps its items whole, at their one-line width: when the name leaves no room
						     the chip moves under it on one line. Only a chip wider than the whole row wraps its
						     text, still one box and never cut. Its own border and surface keep it apart from the
						     head's hover and open surface. The name breaks only where it does not fit, never right
						     after a hyphen (`HyphenGlue`); a word longer than the row breaks inside rather than running
						     out of the card (`overflow-wrap: anywhere`, which also lets the name shrink to the row). -->
						<div class="flex flex-wrap items-center gap-x-2 gap-y-1" data-testid="api-card-title">
							<span class="text-sm font-medium [overflow-wrap:anywhere]" data-profile-name>{#if setUpByMember(profile)}<MarkedLine text={shownWhole(profile.name)} mono={false} glueHyphens />{:else}<HyphenGlue text={profile.name} />{/if}</span>
							{#if authChipLabel(profile.auth, profile.built_in_provider)}{@const chip = authChipLabel(profile.auth, profile.built_in_provider)!}{@const chipText = chip.values ? tf(chip.key, chip.values) : t(chip.key)}<span class="text-xs max-w-full rounded-[var(--radius-sm)] border border-border bg-bg px-1.5 py-0.5 text-text-muted" title={chipText} data-testid="api-auth-chip">{chipText}</span>{/if}
						</div>
						<!-- The address is the profile's own value: its invisible characters printed as their code
						     point (`shownWhole`), kept whole between its dots and slashes. -->
						<p class="text-xs text-text-subtle mt-1 font-mono"><WholeValue value={plainText(shownWhole(profile.base_url))} kind="url" testid="api-base-url" /></p>
						{#if connectionLine(profile.oauth_grant)}
							{@const conn = connectionParts(connectionLine(profile.oauth_grant)!)}
							<p class="text-xs text-text-muted mt-1" data-testid="api-connection"><MarkedLine text={conn.lead} />{#if conn.account !== null}<MarkedValue text={conn.account} testid="api-connection-account" />{/if}{conn.after}</p>
						{/if}
					</button>
					<!-- The actions in a row of their own, each with its name in view: a touch screen shows
					     no tooltip, and texts that send the owner here name the button by its label. The head
					     above keeps the whole width for the name, its chip and the address. -->
					<div class="flex flex-wrap items-center gap-2 border-t border-border px-4 py-2" data-testid="api-actions">
						<button onclick={() => manageInChat(profile)} data-testid="api-manage-in-chat"
							class="inline-flex items-center gap-1.5 rounded-[var(--radius-sm)] px-2 py-1 text-xs text-text-muted hover:text-text hover:bg-bg-muted transition-colors">
							<Icon name="chat" size="xs" />
							<span>{t('apis.manage_in_chat')}</span>
						</button>
						{#if released(profile)}
						<span class="text-xs text-text-muted" data-testid="api-released-for-runs">{t('apis.released_for_runs')}</span>
						{:else if releasable(profile)}
						<button onclick={() => releaseForRuns(profile)}
							disabled={releasing === profile.id}
							data-testid="api-release-for-runs"
							class="rounded-[var(--radius-sm)] px-2 py-1 text-xs text-text-muted hover:text-text hover:bg-bg-muted transition-colors disabled:opacity-40 disabled:cursor-not-allowed">
							{t('apis.release_for_runs')}
						</button>
						{/if}
						{#if isOwnerSession()}
						<button onclick={() => deleteProfile(profile)}
							disabled={deleting === profile.id}
							aria-label={t('apis.delete')}
							data-testid="api-delete"
							class="ml-auto rounded-[var(--radius-sm)] px-2 py-1 text-xs text-text-subtle hover:text-danger hover:bg-danger/10 transition-colors disabled:opacity-40 disabled:cursor-not-allowed">
							{t('apis.delete')}
						</button>
						{/if}
					</div>
					{#if revocationView(profile.oauth_grant, notices.get(profile.id), now)}
						{@const view = revocationView(profile.oauth_grant, notices.get(profile.id), now)!}
						<div class="border-t border-border px-4 py-3 space-y-2 text-xs text-text-muted" data-testid="api-revoked">
							{#if view.kind === 'revoked' || view.kind === 'pending'}
								{@const since = view.kind === 'revoked' ? view.revokedAt : view.notice.revokedAt}
								{#if since}<p>{tf('apis.revoked_on', { date: longDay(since, getLocale()) })}</p>{/if}
							{:else if view.kind === 'ended'}
								<p data-testid="api-access-ended">{t('apis.access_ended')}</p>
							{/if}
							<!-- First the dates and the way out with its button; the long text below, closed. -->
							{#if view.notice}
								<p data-testid="api-erasure-window">{tf('apis.erasure_window', { earliest: longDay(view.notice.holdUntil, getLocale()), latest: longDay(view.notice.deadline, getLocale()) })}</p>
								{#if view.kind === 'revoked' && view.avertable}
									<p data-testid="api-erasure-avert">{t('apis.erasure_notice_avert')}</p>
								{:else if view.kind === 'reconnected' && view.avertable}
									<p data-testid="api-erasure-avert">{tf('apis.erasure_reconnected_avert', { who: view.who })}</p>
								{:else if view.kind === 'connectedAgain'}
									<p data-testid="api-erasure-avert">{t('apis.erasure_connected_again_avert')}</p>
								{:else if view.kind === 'pending'}
									<p data-testid="api-erasure-avert">{t('apis.erasure_pending_avert')}</p>
								{/if}
							{/if}
							{#if viewLinks(view)}
								{#if profile.reader_may_connect !== false && connectOff(profile)}
									<!-- Where the link would stand: the engine would refuse the reconnect after the sign-in. -->
									<p data-testid="api-connect-off">{connectOffText(profile, 'reconnect')}</p>
								{:else if profile.reader_may_connect !== false}
									<!-- A full page load: the engine's route answers with a page or a redirect to the provider. -->
									<a href={connectHref(getApiBase(), profile.id)} data-sveltekit-reload data-testid="api-reconnect"
										class="inline-block rounded-[var(--radius-sm)] bg-accent/10 px-3 py-1.5 text-sm text-accent-text hover:bg-accent/15">{t('apis.reconnect')}</a>
								{:else if isOwnerSession()}
									<!-- The owner, on a profile a person with access set up: the line below the card says why. -->
								{:else}
									<!-- No link (U-109): to a mandate the server says `false` for a profile it did not
									     set up; the line says why. -->
									<p data-testid="api-reconnect-not-yours">{t('apis.reconnect_not_yours')}</p>
								{/if}
							{/if}
							{#if view.notice}
								{@const dates = { revoked: longDay(view.notice.revokedAt, getLocale()), earliest: longDay(view.notice.holdUntil, getLocale()), latest: longDay(view.notice.deadline, getLocale()) }}
								<details data-testid="api-erasure-details">
									<summary class="cursor-pointer text-text-subtle hover:text-text">{t('apis.erasure_details')}</summary>
									{#if view.kind === 'revoked'}
										<p class="mt-2" data-testid="api-erasure-notice">{tf('apis.erasure_notice', dates)} {t('apis.erasure_notice_tail')}</p>
									{:else if view.kind === 'reconnected'}
										<p class="mt-2" data-testid="api-erasure-reconnected">{tf('apis.erasure_reconnected_notice', { ...dates, who: view.who })}</p>
									{:else if view.kind === 'connectedAgain'}
										<p class="mt-2" data-testid="api-erasure-connected-again">{tf('apis.erasure_connected_again_notice', dates)}</p>
									{:else if view.kind === 'pending'}
										<p class="mt-2" data-testid="api-erasure-pending">{tf('apis.erasure_pending_notice', dates)}</p>
									{/if}
								</details>
							{/if}
						</div>
					{/if}
					<!-- A store's access end (U-391), as `accessLine` has it. -->
					{#if accessLine(profile)}
						{@const line = accessLine(profile)!}
						{@const access = line.access}
						<div class="border-t border-border px-4 py-3 space-y-2 text-xs text-text-muted" data-testid="api-access-ends">
							{#if access.kind === 'soon'}
								<p data-testid="api-access-ends-text">{isOwnerSession() ? `${tf('apis.access_ends_on', { date: access.date })} ${t('apis.access_ends_way')}` : tf('apis.access_ends_on', { date: access.date })}</p>
							{:else}
								<p data-testid="api-access-ended">{t('apis.access_ended')}</p>
							{/if}
							{#if !line.button}
								<!-- The revocation view above already offers the way. -->
							{:else if access.mayConnect && connectOff(profile)}
								<p data-testid="api-connect-off">{connectOffText(profile, 'reconnect')}</p>
							{:else if access.mayConnect}
								<a href={connectHref(getApiBase(), profile.id)} data-sveltekit-reload data-testid="api-reconnect"
									class="inline-block rounded-[var(--radius-sm)] bg-accent/10 px-3 py-1.5 text-sm text-accent-text hover:bg-accent/15">{t('apis.reconnect')}</a>
							{:else if isOwnerSession()}
								<!-- The owner, on a profile a person with access set up: the line below says why. -->
							{:else}
								<p data-testid="api-reconnect-not-yours">{t('apis.reconnect_not_yours')}</p>
							{/if}
						</div>
					{/if}
					{#if isOwnerSession() && setUpByMember(profile) && profile.auth?.type === 'oauth2'}
						<!-- No connect for the owner on a profile a person with access set up: the view hides a
						     connection the owner makes there from every reader, the owner included, so it would show as
						     connected and carry nothing (`hiddenFromProfile`); the engine refuses the start too. The line
						     names the way, taking it over in the chat, below the app credentials where the first connect
						     would stand, and only where the engine says that save goes through (`owner_may_take_over`): not
						     over that person's connection while their access lasts. Its own row, outside the form, so it
						     stands whatever state the form is in (loading, failed, other names). The client pair can still
						     be set for that person. -->
						{#if onBuiltInProvider(profile)}
							<div class="border-t border-border px-4 py-3">
								<PresetClientForm profileId={profile.id} connectHref={null} />
							</div>
						{/if}
						{#if profile.owner_may_take_over === true}
							<div class="border-t border-border px-4 py-3" data-testid="api-set-up-by-member-row">
								<p class="text-sm text-text-muted" data-testid="api-set-up-by-member">{t('apis.set_up_by_member_owner')}</p>
							</div>
						{/if}
					{:else if onBuiltInProvider(profile) && isOwnerSession()}
						<div class="border-t border-border px-4 py-3">
							<PresetClientForm profileId={profile.id} connectHref={notYetConnected(profile) && !connectOff(profile) ? connectHref(getApiBase(), profile.id) : null}
								connectOff={notYetConnected(profile) && connectOff(profile) ? connectOffText(profile, 'first') : null} />
						</div>
					{:else if notYetConnected(profile) && profile.reader_client_withheld === false && profile.reader_may_connect !== false && connectOff(profile)}
						<!-- Where the first connect of the person who set it up would stand: the engine would refuse it. -->
						<div class="border-t border-border px-4 py-3 text-xs text-text-muted">
							<p data-testid="api-connect-off">{connectOffText(profile, 'first')}</p>
						</div>
					{:else if notYetConnected(profile) && profile.reader_client_withheld === false && profile.reader_may_connect !== false}
						<!-- The person who set it up, once the owner released the client pair to it: the first connect. -->
						<div class="border-t border-border px-4 py-3">
							<a href={connectHref(getApiBase(), profile.id)} data-sveltekit-reload data-testid="api-connect-first-member"
								class="inline-block rounded-[var(--radius-sm)] bg-accent/10 px-3 py-1.5 text-sm text-accent-text hover:bg-accent/15">{t('apis.connect_first')}</a>
						</div>
					{:else if notYetConnected(profile) && profile.reader_client_withheld === true}
						<!-- The person who set it up, before the owner released the client pair: who has to act. -->
						<div class="border-t border-border px-4 py-3 text-xs text-text-muted">
							<p data-testid="api-connect-first-withheld">{t('apis.connect_first_client_withheld')}</p>
						</div>
					{:else if notYetConnected(profile) && profile.reader_may_connect === false}
						<!-- The server says `false` only to a mandate, which connects only a profile it set up. -->
						<div class="border-t border-border px-4 py-3 text-xs text-text-muted">
							<p data-testid="api-connect-first-not-yours">{t('apis.connect_first_not_yours')}</p>
						</div>
					{/if}
					<!-- The description is free text the profile was written with, a word or a sentence; under
					     its label in the opened card, whole and wrapped, not unlabelled in the head. One a person
					     with access wrote is set apart in the owner's view, the label stays lynox's words. -->
					{#if expanded === profile.id && profile.description}
						<div class="border-t border-border px-4 py-3">
							<p class="text-xs text-text-muted whitespace-normal break-words" data-testid="api-description" data-profile-description>{#if setUpByMember(profile)}<MarkedLine text={tf('apis.description', { text: shownWhole(profile.description) })} mono={false} />{:else}{tf('apis.description', { text: profile.description })}{/if}</p>
						</div>
					{/if}
					{#if expanded === profile.id && profile.endpoints && profile.endpoints.length > 0}
						<div class="border-t border-border px-4 py-3 space-y-1">
							<p class="text-xs font-mono uppercase tracking-widest text-text-subtle mb-2">{t('apis.endpoints')} ({profile.endpoints.length})</p>
							{#each profile.endpoints as ep}
								<div class="flex gap-2 text-xs">
									<span class="rounded-[var(--radius-sm)] bg-accent/10 text-accent-text px-1.5 py-0.5 font-mono">{ep.method}</span>
									<span class="font-mono text-text-muted">{ep.path}</span>
									<span class="text-text-subtle">{ep.description}</span>
								</div>
							{/each}
						</div>
					{/if}
				</div>
			{/each}
		</div>
	{/if}

	<!-- The plugin doors treated like other writes: the owner's alone, so a mandate's session does not show them. -->
	<!-- Only with entries: a list that could not be loaded is left out, as one with none. -->
	{#if isOwnerSession() && doorAllows.length > 0}
		<section class="mt-8 space-y-2" data-testid="plugin-door-allows">
			<h2 class="text-sm font-medium">{t('apis.plugin_doors.title')}</h2>
			<p class="text-xs text-text-subtle" data-plugin-doors-intro>{t('apis.plugin_doors.intro')}</p>
			{#if doorsFailed !== null}
				<p class="text-sm text-danger" role="alert">{doorsFailed}</p>
			{/if}
			{#each doorAllows as allow (`${allow.host} ${allow.door} ${allow.name}`)}
				<div class="flex items-center justify-between gap-3 rounded-[var(--radius-md)] border border-border p-3" data-plugin-door>
					<span class="text-sm break-words">{tf('apis.plugin_doors.row', { route: allow.route, host: allow.host })}</span>
					<button
						type="button"
						class="text-xs text-text-subtle hover:text-danger transition-colors shrink-0"
						disabled={doorRemoving}
						onclick={() => void removeDoor(allow)}
					>{t('common.remove')}</button>
				</div>
			{/each}
		</section>
	{/if}
</div>
