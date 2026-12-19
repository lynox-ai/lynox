<script lang="ts">
	import { getApiBase } from '../config.svelte.js';
	import { throwIfRefused } from '../api/save-refusal.js';
	import { cpSuppliesLLMKey } from '../utils/billing-tier.js';
	import { t } from '../i18n.svelte.js';
	import { clearError } from '../stores/chat.svelte.js';
	import { untrack } from 'svelte';
	import { isOwnerSession, loadSettingsViewer } from '../stores/settings-viewer.svelte.js';
	import { MISTRAL_API_BASE, isMistralPresetBase } from '../utils/mistral-endpoint.js';
	import { keyCheckError, type KeyCheck } from '../utils/setup-key-check.js';
	import { bumpConfigEpoch } from '../stores/config-epoch.svelte.js';

	type Provider = 'anthropic' | 'mistral' | 'openai';

	let apiKeyMissing = $state(false);
	let dismissed = $state(false);
	let showWizard = $state(false);
	let managedMode = $state<string | null>(null);
	let loaded = $state(false);

	// Wizard steps: 'provider' → 'credentials'
	let step = $state<'provider' | 'credentials'>('provider');
	let selectedProvider = $state<Provider>('anthropic');

	// Credential fields
	let anthropicKey = $state('');
	let mistralKey = $state('');
	let mistralModel = $state('mistral-large-2512');
	let openaiUrl = $state('');
	let openaiKey = $state('');
	let openaiModel = $state('llama3.2');

	let saving = $state(false);
	let saveError = $state('');
	let saveSuccess = $state(false);

	async function loadSetupState(): Promise<void> {
		// Setting up the provider is the owner's (PUT /api/secrets and PUT /api/config are owner-only),
		// so only the owner's session gets the banner and the wizard, once the server said so.
		// Asked alongside the status, not before it: the owner's banner waits for the slower of the two
		// answers, not for both in turn.
		const viewerRead = loadSettingsViewer();
		try {
			const res = await fetch(`${getApiBase()}/secrets/status`);
			if (res.ok) {
				const data = (await res.json()) as { provider: string; api_base_url?: string; openai_model_id?: string; managed?: string | null; configured: Record<string, boolean> };
				// Narrow against the current Provider union explicitly. Legacy configs
				// can still carry `provider: 'vertex'` or `'custom'` (Anthropic-compat
				// proxy); both are valid engine paths but no longer offered by the
				// wizard, so we fall back to the anthropic credential form rather
				// than smuggle an out-of-union string into `selectedProvider`.
				const raw = data.provider ?? 'anthropic';
				const narrowed: Provider = raw === 'mistral' || raw === 'openai' ? raw : 'anthropic';
				// Mistral + Custom both persist as `provider: 'openai'`. Sniff the
				// Mistral base URL so re-opening the wizard restores the Mistral
				// credential form instead of showing the generic Custom URL field.
				const restored: Provider = narrowed === 'openai' && isMistralPresetBase(data.api_base_url)
					? 'mistral'
					: narrowed;
				selectedProvider = restored;

				// Restore the previously chosen model + base URL so the user re-opens
				// the wizard prefilled with their last selection instead of generic
				// defaults (Ollama URL + llama3.2 model). Pre-fix the customer who
				// chose Mistral-medium-2511 and dropped back here saw an Ollama-shaped
				// Custom form even after the provider was correctly restored.
				if (restored === 'mistral' && data.openai_model_id) {
					mistralModel = data.openai_model_id;
				}
				if (restored === 'openai') {
					if (data.api_base_url) openaiUrl = data.api_base_url;
					if (data.openai_model_id) openaiModel = data.openai_model_id;
				}
				// Canonical tier or null: the engine normalizes legacy ids (`eu` → `managed`,
				// `starter` → `hosted`) before it answers, so no legacy value reaches this.
				managedMode = data.managed ?? null;

				apiKeyMissing = !data.configured['api_key'];
				if (apiKeyMissing) {
					const wasDismissed = localStorage.getItem('lynox-setup-dismissed');
					showWizard = !wasDismissed;
					dismissed = !!wasDismissed;
					// CP-key tiers (cpSuppliesLLMKey): the CP provides
					// the LLM endpoint + key, customer just enters their Anthropic key
					// → skip the picker, jump straight to credentials. Hosted (BYOK)
					// and self-host both show the picker so the customer can pick
					// Anthropic / Mistral / Custom freely.
					if (cpSuppliesLLMKey(managedMode)) {
						selectedProvider = 'anthropic';
						step = 'credentials';
					}
				}
			}
		} catch { /* silent — StatusBar handles engine-down state */ }
		await viewerRead;
		loaded = true;
	}

	// Once, on mount: `untrack` keeps the state the load reads from re-running it.
	$effect(() => {
		untrack(() => void loadSetupState());
	});

	function dismiss() {
		dismissed = true;
		showWizard = false;
		localStorage.setItem('lynox-setup-dismissed', '1');
	}

	function openWizard() {
		showWizard = true;
		step = 'provider';
		saveError = '';
		saveSuccess = false;
	}

	function selectProvider(p: Provider) {
		selectedProvider = p;
		step = 'credentials';
		saveError = '';
	}

	function goBack() {
		step = 'provider';
		saveError = '';
	}

	const canSave = $derived(
		selectedProvider === 'anthropic' ? !!anthropicKey.trim() :
		selectedProvider === 'mistral' ? !!mistralKey.trim() :
		selectedProvider === 'openai' ? !!openaiUrl.trim() :
		false
	);

	async function saveCredentials() {
		if (!canSave) return;
		saving = true;
		saveError = '';
		try {
			const base = getApiBase();

			// Mistral + Custom OpenAI-compatible both flow through the same `openai`
			// adapter under the hood; the user-facing labels stay distinct so a new
			// user picking "Mistral" doesn't have to know the routing detail.
			const persistedProvider = selectedProvider === 'anthropic' ? 'anthropic' : 'openai';
			const providerConfig: Record<string, unknown> = { provider: persistedProvider };
			if (selectedProvider === 'mistral') {
				providerConfig['api_base_url'] = MISTRAL_API_BASE;
				providerConfig['openai_model_id'] = mistralModel.trim() || 'mistral-large-2512';
			}
			if (selectedProvider === 'openai') {
				providerConfig['api_base_url'] = openaiUrl.trim();
				providerConfig['openai_model_id'] = openaiModel.trim() || 'llama3.2';
			}

			// 0. Pre-flight key validation. Mirrors the CLI installer's
			// 3-state probe (`valid` / `invalid` / `network-error`) — invalid
			// blocks the save with the engine's reason, network-error and
			// fetch failures are non-blocking so a flaky upstream doesn't
			// trap the user. The engine endpoint reuses the validate
			// functions used by `lynox init` so a typo'd key never silently
			// lands in the vault + walks the user through 5 min of onboarding
			// before dead-ending at a 401 on first chat (HN-launch eve
			// self-host walkthrough finding).
			const keyForValidation = selectedProvider === 'anthropic' ? anthropicKey.trim()
				: selectedProvider === 'mistral' ? mistralKey.trim()
				: openaiKey.trim();
			if (keyForValidation) {
				const validateBody: Record<string, unknown> = {
					provider: selectedProvider,
					key: keyForValidation,
				};
				if (selectedProvider === 'mistral') {
					validateBody['api_base_url'] = MISTRAL_API_BASE;
				}
				if (selectedProvider === 'openai') {
					validateBody['api_base_url'] = openaiUrl.trim();
				}
				let validateState: 'valid' | 'invalid' | 'network-error' | null = null;
				let validateError = '';
				try {
					const validateRes = await fetch(`${base}/secrets/validate-key`, {
						method: 'POST',
						headers: { 'Content-Type': 'application/json' },
						body: JSON.stringify(validateBody),
					});
					if (validateRes.ok) {
						const v = (await validateRes.json()) as KeyCheck;
						validateState = v.state;
						validateError = keyCheckError(v);
					}
				} catch {
					// Fetch failed (engine unreachable, CORS, etc.) — treat as
					// non-blocking; the engine will surface a real error on
					// first chat run.
				}
				if (validateState === 'invalid') {
					saveError = validateError || 'Invalid API key';
					saving = false;
					return;
				}
			}

			// 1. Save credentials to vault FIRST. The engine's PUT /api/config
			// validates `provider:'openai'` configs eagerly and requires the
			// vault to already contain an OPENAI_API_KEY (or it 500s with
			// "OpenAI provider requires apiKey" — caught on a fresh Mistral
			// pick during HN-launch self-host walkthrough). Anthropic doesn't
			// trip the same eager check, but saving the secret first is
			// always safe ordering: secret-only state is a no-op until the
			// matching provider config lands.
			if (selectedProvider === 'anthropic') {
				await saveSecret('ANTHROPIC_API_KEY', anthropicKey.trim());
			} else if (selectedProvider === 'mistral') {
				await saveSecret('OPENAI_API_KEY', mistralKey.trim());
			} else if (selectedProvider === 'openai' && openaiKey.trim()) {
				await saveSecret('OPENAI_API_KEY', openaiKey.trim());
			}

			// 2. Persist provider config. Validation now passes because the
			// vault entry is already present.
			const configRes = await fetch(`${base}/config`, {
				method: 'PUT',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(providerConfig),
			});
			// T2-P3: surface the 400 body's `error` field so the user sees
			// "provider:'openai' requires api_base_url" instead of a generic
			// "Save failed" toast (the legacy throw + swallowed-error catch
			// below dropped the server reason on the floor — saveCredentials
			// was the worst-offender entry point because the cross-field
			// validation for the OpenAI-compat provider lives there).
			await throwIfRefused(configRes);
			bumpConfigEpoch();

			saveSuccess = true;
			apiKeyMissing = false;
			clearError();
			localStorage.removeItem('lynox-setup-dismissed');
			// Reload after short delay so the engine picks up the new credentials
			setTimeout(() => { window.location.reload(); }, 1500);
		} catch (err) {
			// T2-P3: surface the actual error message (server validation
			// hint, network failure, etc.) instead of the generic i18n
			// fallback. Pre-fix, every failure looked identical to the
			// user — including the OpenAI cross-field validation case
			// that has a precise field-naming reason.
			const msg = err instanceof Error ? err.message : '';
			saveError = msg || t('setup.save_error');
		}
		saving = false;
	}

	async function saveSecret(name: string, value: string): Promise<void> {
		const res = await fetch(`${getApiBase()}/secrets/${encodeURIComponent(name)}`, {
			method: 'PUT',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ value }),
		});
		if (!res.ok) throw new Error(`Failed to save ${name}`);
	}

	function onKeydown(e: KeyboardEvent) {
		if (e.key === 'Enter' && canSave && step === 'credentials') void saveCredentials(); /* reports its own errors in the banner */
		if (e.key === 'Escape') dismiss();
	}

	const providers: { id: Provider; label: string; desc: string }[] = [
		{ id: 'anthropic', label: 'Claude (Anthropic)', desc: 'setup.provider_anthropic_desc' },
		{ id: 'mistral', label: 'Mistral', desc: 'setup.provider_mistral_desc' },
		{ id: 'openai', label: 'Custom (OpenAI-compatible)', desc: 'setup.provider_openai_desc' },
	];

	const subtitleKey = $derived(
		selectedProvider === 'mistral' ? 'setup.subtitle_mistral' :
		selectedProvider === 'openai' ? 'setup.subtitle_openai' :
		'setup.subtitle'
	);

	const inputClass = 'w-full rounded-[var(--radius-md)] border border-border bg-bg px-3 py-2.5 text-sm text-text font-mono placeholder:text-text-subtle focus:outline-none focus:border-accent focus:ring-1 focus:ring-accent';
</script>

<!-- Setup Wizard Modal -->
{#if loaded && showWizard && apiKeyMissing && isOwnerSession()}
	<div class="fixed inset-0 z-[60] flex items-center justify-center bg-bg-overlay/60 backdrop-blur-sm p-4">
		<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
		<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
		<div
			class="bg-bg-subtle border border-border rounded-[var(--radius-lg)] shadow-2xl w-full max-w-md"
			role="dialog"
			aria-label={t('setup.title')}
			tabindex="0"
			onkeydown={onKeydown}
		>
			<div class="p-6 space-y-5">
				<!-- Header -->
				<div>
					<h2 class="text-lg font-semibold text-text">{managedMode ? t('setup.title_byok') : t('setup.title')}</h2>
					{#if step === 'provider' && !managedMode}
						<p class="text-sm text-text-secondary mt-1">{t('setup.provider_select')}</p>
					{:else if managedMode}
						<p class="text-sm text-text-secondary mt-1">{t('setup.subtitle_byok')}</p>
					{:else}
						<p class="text-sm text-text-secondary mt-1">{t(subtitleKey)}</p>
					{/if}
				</div>

				<!-- Success state -->
				{#if saveSuccess}
					<div class="flex flex-col items-center gap-3 py-6">
						<div class="h-12 w-12 rounded-full bg-success/20 flex items-center justify-center">
							<svg xmlns="http://www.w3.org/2000/svg" class="h-6 w-6 text-success" viewBox="0 0 20 20" fill="currentColor">
								<path fill-rule="evenodd" d="M16.707 5.293a1 1 0 010 1.414l-8 8a1 1 0 01-1.414 0l-4-4a1 1 0 011.414-1.414L8 12.586l7.293-7.293a1 1 0 011.414 0z" clip-rule="evenodd" />
							</svg>
						</div>
						<p class="text-sm text-success font-medium">{t('setup.success')}</p>
					</div>

				<!-- Step 1: Provider selection (self-hosted only) -->
				{:else if step === 'provider' && !managedMode}
					<div class="space-y-2">
						{#each providers as p}
							<button
								onclick={() => selectProvider(p.id)}
								class="w-full text-left rounded-[var(--radius-md)] border px-4 py-3 transition-all
									{selectedProvider === p.id && step === 'provider'
										? 'border-accent bg-accent/5'
										: 'border-border hover:border-accent/50 hover:bg-bg'}"
							>
								<span class="text-sm font-medium text-text">{p.label}</span>
								<span class="block text-xs text-text-subtle mt-0.5">{t(p.desc)}</span>
							</button>
						{/each}
					</div>

					<div class="flex items-center justify-between pt-1">
						<button
							onclick={dismiss}
							class="text-sm text-text-subtle hover:text-text transition-colors"
						>
							{t('setup.skip')}
						</button>
					</div>

				<!-- Step 2: Credentials -->
				{:else}
					<div class="space-y-3">
						{#if selectedProvider === 'anthropic'}
							<div class="space-y-2">
								<label for="setup-api-key" class="text-sm font-medium text-text">{t('setup.label')}</label>
								<input
									id="setup-api-key"
									type="password"
									bind:value={anthropicKey}
									placeholder="sk-ant-..."
									autocomplete="off"
									class={inputClass}
								/>
								<p class="text-xs text-text-subtle">
									{t('setup.hint')}
									<a href="https://console.anthropic.com/settings/keys" target="_blank" rel="noopener" class="text-accent-text hover:underline">console.anthropic.com</a>
								</p>
							</div>

						{:else if selectedProvider === 'mistral'}
							<div class="space-y-2">
								<label for="setup-mistral-model" class="text-sm font-medium text-text">{t('setup.label_mistral_model')}</label>
								<select
									id="setup-mistral-model"
									bind:value={mistralModel}
									class={inputClass}
								>
									<option value="mistral-large-2512">mistral-large-2512 (recommended)</option>
									<option value="ministral-14b-2512">ministral-14b-2512 (balanced cost/quality)</option>
									<option value="ministral-8b-2512">ministral-8b-2512 (low-cost orchestration)</option>
									<option value="codestral-2508">codestral-2508 (code-focused)</option>
								</select>
							</div>
							<div class="space-y-2">
								<label for="setup-mistral-key" class="text-sm font-medium text-text">{t('setup.label_mistral_key')}</label>
								<input
									id="setup-mistral-key"
									type="password"
									bind:value={mistralKey}
									placeholder="..."
									autocomplete="off"
									class={inputClass}
								/>
								<p class="text-xs text-text-subtle">
									{t('setup.hint_mistral')}
									<a href="https://console.mistral.ai/api-keys/" target="_blank" rel="noopener" class="text-accent-text hover:underline">console.mistral.ai</a>
								</p>
							</div>

						{:else if selectedProvider === 'openai'}
							<div class="space-y-2">
								<label for="setup-openai-url" class="text-sm font-medium text-text">{t('setup.label_openai_url')}</label>
								<input
									id="setup-openai-url"
									type="url"
									bind:value={openaiUrl}
									placeholder="http://localhost:11434/v1"
									autocomplete="off"
									class={inputClass}
								/>
							</div>
							<div class="space-y-2">
								<label for="setup-openai-model" class="text-sm font-medium text-text">{t('setup.label_openai_model')}</label>
								<input
									id="setup-openai-model"
									type="text"
									bind:value={openaiModel}
									placeholder="llama3.2"
									autocomplete="off"
									class={inputClass}
								/>
							</div>
							<div class="space-y-2">
								<label for="setup-openai-key" class="text-sm font-medium text-text">{t('setup.label_openai_key')} <span class="text-text-subtle font-normal">({t('setup.optional')})</span></label>
								<input
									id="setup-openai-key"
									type="password"
									bind:value={openaiKey}
									placeholder=""
									autocomplete="off"
									class={inputClass}
								/>
							</div>
							<p class="text-xs text-text-subtle">{t('setup.hint_openai')}</p>
						{/if}
					</div>

					{#if saveError}
						<p class="text-sm text-danger">{saveError}</p>
					{/if}

					<!-- Actions -->
					<div class="flex items-center justify-between pt-1">
						{#if !cpSuppliesLLMKey(managedMode)}
							<!-- Self-host AND Hosted-BYOK (starter) both surface the picker
							     above this step, so the user has a real provider choice
							     to go back to. Pre-fix, starter users were treated like
							     CP-pre-configured (managed) and shown a Skip button only,
							     trapping them on the provider the picker landed on if
							     they wanted Mistral after seeing the Anthropic-default
							     credential form (demo-walk hardening). -->
							<button
								onclick={goBack}
								class="text-sm text-text-subtle hover:text-text transition-colors"
							>
								{t('setup.back')}
							</button>
						{:else}
							<button
								onclick={dismiss}
								class="text-sm text-text-subtle hover:text-text transition-colors"
							>
								{t('onboard.vault_skip_btn')}
							</button>
						{/if}
						<button
							onclick={saveCredentials}
							disabled={saving || !canSave}
							class="rounded-[var(--radius-md)] bg-accent px-4 py-2 text-sm font-medium text-white hover:bg-accent-hover transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
						>
							{saving ? t('common.saving') : t('setup.save')}
						</button>
					</div>
				{/if}
			</div>
		</div>
	</div>
{/if}

<!-- Banner (after wizard dismissed or on revisit) -->
{#if loaded && apiKeyMissing && !showWizard && !dismissed && isOwnerSession()}
	<div role="alert" class="flex items-center justify-between gap-3 border-b border-warning/30 bg-warning/10 px-4 py-2 text-sm text-warning shrink-0">
		<div class="flex items-center gap-2 min-w-0">
			<svg xmlns="http://www.w3.org/2000/svg" class="h-4 w-4 shrink-0" viewBox="0 0 20 20" fill="currentColor">
				<path fill-rule="evenodd" d="M8.485 2.495c.673-1.167 2.357-1.167 3.03 0l6.28 10.875c.673 1.167-.17 2.625-1.516 2.625H3.72c-1.347 0-2.189-1.458-1.515-2.625L8.485 2.495zM10 5a.75.75 0 01.75.75v3.5a.75.75 0 01-1.5 0v-3.5A.75.75 0 0110 5zm0 9a1 1 0 100-2 1 1 0 000 2z" clip-rule="evenodd" />
			</svg>
			<span>{t('banner.api_key_missing')}</span>
		</div>
		<div class="flex items-center gap-2 shrink-0">
			<button onclick={openWizard} class="rounded-[var(--radius-sm)] bg-warning/20 px-2.5 py-1 text-xs font-medium hover:bg-warning/30 transition-colors">
				{t('banner.api_key_action')}
			</button>
			<button onclick={dismiss} class="text-warning/60 hover:text-warning transition-colors" aria-label={t('banner.dismiss')}>
				<svg xmlns="http://www.w3.org/2000/svg" class="h-4 w-4" viewBox="0 0 20 20" fill="currentColor">
					<path fill-rule="evenodd" d="M4.293 4.293a1 1 0 011.414 0L10 8.586l4.293-4.293a1 1 0 111.414 1.414L11.414 10l4.293 4.293a1 1 0 01-1.414 1.414L10 11.414l-4.293 4.293a1 1 0 01-1.414-1.414L8.586 10 4.293 5.707a1 1 0 010-1.414z" clip-rule="evenodd" />
				</svg>
			</button>
		</div>
	</div>
{/if}
