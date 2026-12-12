<script lang="ts">
	// === Connection form of a profile on a built-in provider ===
	//
	// The one place the owner enters the Client ID and Client Secret of the app they created at
	// the provider (bexio, Shopify). The engine stores both under names the provider's id derives
	// and refuses the secret everywhere else, the chat and the free secret write included, so this
	// form is the only way in. The secret is sent once in the PUT body and never comes back: the
	// engine only says whether one is stored.
	import { getApiBase } from '../config.svelte.js';
	import { t, tf } from '../i18n.svelte.js';
	import { ensureOk, loadFailedText } from '../load-failed.js';
	import { presetProviderLabel } from '../utils/preset-provider-label.js';
	import WholeValue from './WholeValue.svelte';

	// `connectHref`: the engine's connect route for this profile, given by the page only while the
	// profile has no grant and no revocation of one to show; with the secret saved, the form then
	// offers the first connect right below the app credentials. `connectOff`: the sentence that
	// stands there instead, when the engine would refuse that connect after the sign-in.
	let { profileId, connectHref = null, connectOff = null }: { profileId: string; connectHref?: string | null; connectOff?: string | null } = $props();

	interface ClientState {
		preset: string;
		client_id: string | null;
		client_secret_set: boolean;
		redirect_uri: string;
		/** The profile reads its app from names of its own, so nothing entered here reaches it. */
		reads_other_names?: boolean;
	}

	let client = $state<ClientState | null>(null);
	/** Why the client could not be read, or null while it could; its sentence names a 429. */
	let loadFailure = $state<{ cause: unknown } | null>(null);
	let notOwner = $state(false);
	// Set when the engine answered that this save would replace the app the provider's other
	// profiles use. The values stay in the fields until the owner confirms or edits them.
	let confirmReplace = $state(false);
	let clientId = $state('');
	let clientSecret = $state('');
	// With a secret stored the input stays hidden until the owner asks to replace it, so a save
	// that only corrects the Client ID cannot clear the stored secret by accident.
	let replacing = $state(false);
	let saving = $state(false);
	let notice = $state<{ kind: 'ok' | 'error'; text: string } | null>(null);

	const provider = $derived(client ? presetProviderLabel(client.preset) : '');
	// A different client id is a different app, whose secret is not the stored one: the field opens.
	const idDiffers = $derived(client !== null && client.client_id !== null && clientId.trim() !== client.client_id);
	const secretInputShown = $derived(client !== null && (!client.client_secret_set || replacing || idDiffers));
	// Not while another app is being entered: the connect would use the stored one.
	const connectFirst = $derived(connectHref !== null && client !== null && client.client_secret_set && !secretInputShown);
	// Where the first connect would stand, and only there.
	const connectOffShown = $derived(connectOff !== null && client !== null && client.client_secret_set && !secretInputShown);
	const canSave = $derived(
		client !== null && !saving && clientId.trim() !== '' && (secretInputShown ? clientSecret.trim() !== '' : true),
	);

	function url(): string {
		return `${getApiBase()}/api-profiles/${encodeURIComponent(profileId)}/client`;
	}

	async function load(): Promise<void> {
		loadFailure = null;
		notOwner = false;
		try {
			const res = await fetch(url());
			if (res.status === 403) { notOwner = true; return; }
			ensureOk(res);
			const data = (await res.json()) as ClientState;
			client = data;
			clientId = data.client_id ?? '';
		} catch (e) {
			loadFailure = { cause: e };
		}
	}

	async function save(replaceApp = false): Promise<void> {
		if (!canSave || !client) return;
		saving = true;
		notice = null;
		const body: { client_id: string; client_secret?: string; replace_app?: true } = { client_id: clientId.trim() };
		if (secretInputShown) body.client_secret = clientSecret;
		if (replaceApp) body.replace_app = true;
		try {
			const res = await fetch(url(), {
				method: 'PUT',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(body),
			});
			const code = res.status === 409
				? await res.json().then((b: { code?: unknown }) => b.code).catch(() => undefined)
				: undefined;
			confirmReplace = false;
			if (res.status === 403) {
				notice = { kind: 'error', text: t('integrations.preset_client_owner_only') };
			} else if (code === 'replaces_app') {
				confirmReplace = true;
			} else if (code === 'reads_other_names') {
				client = { ...client, reads_other_names: true };
			} else if (!res.ok) {
				notice = { kind: 'error', text: t('integrations.preset_client_save_failed') };
			} else {
				// The secret leaves the page once it is stored: the field is emptied and closed, and
				// what is shown from here on is the engine's own "is saved".
				clientSecret = '';
				replacing = false;
				client = { ...client, client_id: body.client_id, client_secret_set: client.client_secret_set || body.client_secret !== undefined };
				// "With the button below" only where the button is: a connected profile's save just says saved.
				notice = { kind: 'ok', text: t(connectHref !== null ? 'integrations.preset_client_saved' : 'integrations.preset_client_saved_plain') };
			}
		} catch {
			notice = { kind: 'error', text: t('integrations.preset_client_save_failed') };
		}
		saving = false;
	}

	$effect(() => { void profileId; void load(); });
	// An edit after the question was asked is a new save, asked again.
	$effect(() => { void clientId; void clientSecret; confirmReplace = false; });
</script>

{#if notOwner}
	<p class="text-xs text-text-muted">{t('integrations.preset_client_owner_only')}</p>
{:else if loadFailure}
	<p class="text-xs text-danger">{loadFailedText(loadFailure.cause)}</p>
{:else if client?.reads_other_names}
	<p class="text-xs text-warning" data-testid="preset-client-other-names">{t('integrations.preset_client_other_names')}</p>
{:else if client}
	<div class="space-y-3" data-testid="preset-client-form">
		<p class="text-xs font-mono uppercase tracking-widest text-text-subtle">{tf('integrations.preset_client_title', { provider })}</p>
		<p class="text-sm text-text-muted">{tf('integrations.preset_client_intro', { provider })}</p>
		<p class="text-xs text-warning">{t('integrations.preset_client_never_chat')}</p>

		<div>
			<p class="text-xs text-text-muted mb-1">{tf('integrations.preset_client_redirect_label', { provider })}</p>
			<p class="w-full rounded-[var(--radius-md)] border border-border bg-bg px-3 py-2 text-xs font-mono text-text-muted select-all"><WholeValue value={client.redirect_uri} kind="url" testid="preset-redirect-uri" /></p>
		</div>

		<label class="block">
			<span class="text-xs text-text-muted">{t('integrations.preset_client_id_label')}</span>
			<input
				bind:value={clientId}
				type="text"
				autocomplete="off"
				spellcheck="false"
				class="mt-1 w-full rounded-[var(--radius-md)] border border-border bg-bg px-3 py-2 text-sm font-mono outline-none focus:border-border-hover"
			/>
		</label>

		{#if secretInputShown}
			<label class="block">
				<span class="text-xs text-text-muted">{t('integrations.preset_client_secret_label')}</span>
				<input
					bind:value={clientSecret}
					type="password"
					autocomplete="new-password"
					data-1p-ignore
					data-lpignore="true"
					data-testid="preset-client-secret"
					class="mt-1 w-full rounded-[var(--radius-md)] border border-border bg-bg px-3 py-2 text-sm font-mono outline-none focus:border-border-hover"
				/>
			</label>
		{:else}
			<!-- A button's label never breaks: where the line is too narrow for both, the button moves
			     under the note as a whole. It looks like a button (border, padding), so under the note it
			     does not read as the note's next line. -->
			<div class="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
				<p class="text-xs text-text-muted">{t('integrations.preset_client_secret_set')}</p>
				<button
					onclick={() => { replacing = true; }}
					class="whitespace-nowrap rounded-[var(--radius-sm)] border border-border px-3 py-1.5 text-xs text-text-muted hover:border-border-hover hover:text-text transition-colors"
				>
					{t('integrations.preset_client_replace')}
				</button>
			</div>
		{/if}

		{#if confirmReplace}
			<div class="space-y-2" data-testid="preset-client-replace">
				<p class="text-xs text-warning">{tf('integrations.preset_client_replace_app', { provider })}</p>
				<button
					onclick={() => save(true)}
					disabled={saving}
					class="rounded-[var(--radius-sm)] border border-border px-4 py-2 text-sm hover:border-border-hover disabled:opacity-50"
				>
					{t('integrations.preset_client_replace_app_confirm')}
				</button>
			</div>
		{/if}

		<button
			onclick={() => save()}
			disabled={!canSave}
			class="rounded-[var(--radius-sm)] bg-accent px-4 py-2 text-sm text-accent-fg hover:opacity-90 disabled:opacity-50"
		>
			{saving ? t('common.saving') : t('common.save')}
		</button>

		{#if notice}
			<p class="text-xs {notice.kind === 'ok' ? 'text-success' : 'text-danger'}" role="status">{notice.text}</p>
		{/if}

		{#if connectFirst}
			<!-- A full page load: the engine's route answers with a page or a redirect to the provider. -->
			<div class="space-y-2 border-t border-border pt-3" data-testid="api-connect-first">
				<p class="text-sm text-text-muted">{tf('apis.connect_first_intro', { provider })}</p>
				<a href={connectHref} data-sveltekit-reload data-testid="api-connect-first-link"
					class="inline-block rounded-[var(--radius-sm)] bg-accent/10 px-3 py-1.5 text-sm text-accent-text hover:bg-accent/15">{t('apis.connect_first')}</a>
			</div>
		{:else if connectOffShown}
			<p class="border-t border-border pt-3 text-sm text-text-muted" data-testid="api-connect-off">{connectOff}</p>
		{/if}
	</div>
{/if}
