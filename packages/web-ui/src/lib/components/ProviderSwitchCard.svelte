<script lang="ts">
	// The choice the owner has to make before lynox sends anything to a model again: the instance
	// is connected to a Shopify store, the owner picked Mistral, and with the store connected the
	// model texts go to Anthropic. Until the owner decides, the engine holds every model call
	// (exchange-provider-reset.ts). It stands above the chat input and on the LLM settings. A
	// person with access reads that the owner decides first, without the button: only the owner
	// can decide (the server refuses anyone else).
	import { getLocale, t } from '../i18n.svelte.js';
	import { decideProviderSwitch, isOwnerSession, providerSwitchHeld, refreshProviderReset } from '../stores/settings-viewer.svelte.js';

	// The hold starts at the engine's boot, which an open page does not see by itself: ask again on
	// mount and when the tab comes back into view (the same request as the reset line's).
	$effect(() => {
		void refreshProviderReset();
		const onVisible = (): void => { if (document.visibilityState === 'visible') void refreshProviderReset(); };
		document.addEventListener('visibilitychange', onVisible);
		return () => document.removeEventListener('visibilitychange', onVisible);
	});

	let busy = $state(false);
	let failed = $state(false);

	async function decide(): Promise<void> {
		busy = true;
		failed = false;
		const ok = await decideProviderSwitch();
		busy = false;
		failed = !ok;
		if (ok) window.dispatchEvent(new CustomEvent('lynox:provider-changed'));
	}

	const dpaHref = $derived(`https://lynox.ai/${getLocale() === 'de' ? 'de/avv/' : 'dpa'}`);
</script>

{#if providerSwitchHeld()}
	{#if isOwnerSession()}
		<section class="rounded-[var(--radius-md)] border border-border bg-bg-subtle px-3 py-3 text-sm space-y-2" aria-labelledby="provider-switch-title" data-provider-switch>
			<h2 id="provider-switch-title" class="font-medium">{t('llm.provider_switch.title')}</h2>
			<p>{t('llm.provider_switch.body_a')}<a href={dpaHref} target="_blank" rel="noopener" class="text-accent-text underline">{t('llm.provider_switch.dpa_link')}</a>{t('llm.provider_switch.body_b')}</p>
			<div class="flex flex-wrap items-center gap-x-3 gap-y-1">
				<button type="button" onclick={decide} disabled={busy}
					class="rounded-[var(--radius-sm)] bg-accent px-3 py-1.5 text-accent-contrast disabled:opacity-50">{t('llm.provider_switch.button')}</button>
				{#if failed}<span class="text-danger-text" role="alert">{t('llm.provider_switch.failed')}</span>{/if}
			</div>
			<p class="text-text-muted">{t('llm.provider_switch.no')}</p>
		</section>
	{:else}
		<div class="rounded-[var(--radius-md)] border border-border bg-bg-subtle px-3 py-2 text-sm" role="status" data-provider-switch>
			<p>{t('llm.provider_switch.member')}</p>
		</div>
	{/if}
{/if}
