<!--
	Search terms — the country and language DataForSEO looks up the owner's approved search terms for
	(`keyword_settings` in PUT /api/config, owner only). Closed lists, the same the server accepts;
	the names come from the browser in the UI language, sorted by that name. Nothing is preselected
	while nothing is set. A mandate reads the values as text, under the owner notice.
-->
<script lang="ts">
	import { getApiBase } from '../config.svelte.js';
	import { saveFailedText, throwIfRefused } from '../api/save-refusal.js';
	import { getLocale, t } from '../i18n.svelte.js';
	import { addToast } from '../stores/toast.svelte.js';
	import { isMandateSession, isOwnerSession, viewerNote } from '../stores/settings-viewer.svelte.js';
	import OwnerOnlyNotice from './settings-readonly/OwnerOnlyNotice.svelte';
	import ReadOnlyRows from './settings-readonly/ReadOnlyRows.svelte';
	import { KEYWORD_LANGUAGE_CODES, KEYWORD_LOCATION_CODES, keywordChoices, keywordLanguageName, keywordLocationName } from './keyword-cards.js';

	/** What is stored: only a value on the lists counts, anything else reads as not set. */
	let location = $state<number | null>(null);
	let language = $state<string | null>(null);
	let loaded = $state(false);
	let failed = $state(false);
	let saving = $state(false);

	const countries = $derived(keywordChoices(KEYWORD_LOCATION_CODES, (c) => keywordLocationName(c, getLocale()), getLocale()));
	const languages = $derived(keywordChoices(KEYWORD_LANGUAGE_CODES, (c) => keywordLanguageName(c, getLocale()), getLocale()));

	async function load(): Promise<void> {
		try {
			const noteViewer = viewerNote();
			const res = await fetch(`${getApiBase()}/config`);
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			const body = (await res.json()) as { keyword_settings?: { location_code?: unknown; language_code?: unknown } };
			noteViewer(body);
			const set = body.keyword_settings;
			location = typeof set?.location_code === 'number' && KEYWORD_LOCATION_CODES.includes(set.location_code) ? set.location_code : null;
			language = typeof set?.language_code === 'string' && KEYWORD_LANGUAGE_CODES.includes(set.language_code) ? set.language_code : null;
			loaded = true;
			failed = false;
		} catch {
			failed = true;
		}
	}

	async function save(): Promise<void> {
		if (location === null || language === null) return;
		saving = true;
		try {
			// Only this page's own field: the rest of the config is left as stored.
			const res = await fetch(`${getApiBase()}/config`, {
				method: 'PUT',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ keyword_settings: { location_code: location, language_code: language } }),
			});
			await throwIfRefused(res);
			addToast(t('search_terms.saved'), 'success', 3000);
		} catch (e) {
			addToast(saveFailedText(e, t('search_terms.save_failed')), 'error', 5000);
		} finally {
			saving = false;
		}
	}

	$effect(() => { void load(); });

	const mandateRows = $derived([
		{ label: t('search_terms.country'), value: location === null ? t('search_terms.not_set') : keywordLocationName(location, getLocale()) },
		{ label: t('search_terms.language'), value: language === null ? t('search_terms.not_set') : keywordLanguageName(language, getLocale()) },
	]);
</script>

<div class="space-y-6 max-w-3xl mx-auto p-4" data-testid="keyword-search-settings">
	<header>
		<h1 class="text-2xl font-semibold mb-1">{t('settings.search_terms')}</h1>
		<p class="text-sm text-text-muted">{t('search_terms.intro')}</p>
	</header>

	{#if failed}
		<!-- Said where the page would be, not only in a toast that goes: the page stays empty without it. -->
		<p class="text-sm text-text-muted" role="alert" data-testid="search-terms-load-failed">{t('search_terms.load_failed')}</p>
	{:else if !loaded}
		<p class="text-sm text-text-muted">{t('search_terms.loading')}</p>
	{:else if isMandateSession() || !isOwnerSession()}
		<!-- PUT /api/config is the owner's: a mandate, or any other session, reads the values. A mandate
			is never the owner, so the first test only names the mandate; the second decides. -->
		<OwnerOnlyNotice />
		<ReadOnlyRows rows={mandateRows} />
	{:else}
		<section class="space-y-4">
			<label class="block">
				<span class="block text-sm font-medium mb-1">{t('search_terms.country')}</span>
				<select value={location === null ? '' : String(location)}
					onchange={(e) => { const v = e.currentTarget.value; location = v === '' ? null : Number(v); }}
					class="w-full px-2 py-1 border border-border rounded bg-bg" data-testid="search-terms-country">
					<option value="" disabled={location !== null}>{t('search_terms.choose')}</option>
					{#each countries as c (c.value)}
						<option value={String(c.value)}>{c.label}</option>
					{/each}
				</select>
			</label>
			<label class="block">
				<span class="block text-sm font-medium mb-1">{t('search_terms.language')}</span>
				<select value={language ?? ''}
					onchange={(e) => { const v = e.currentTarget.value; language = v === '' ? null : v; }}
					class="w-full px-2 py-1 border border-border rounded bg-bg" data-testid="search-terms-language">
					<option value="" disabled={language !== null}>{t('search_terms.choose')}</option>
					{#each languages as l (l.value)}
						<option value={l.value}>{l.label}</option>
					{/each}
				</select>
			</label>
		</section>
		<div class="flex justify-end">
			<button type="button" onclick={save} disabled={saving || location === null || language === null}
				class="px-4 py-2 bg-accent text-accent-fg rounded hover:opacity-90 disabled:opacity-50" data-testid="search-terms-save">
				{saving ? t('search_terms.saving') : t('search_terms.save')}
			</button>
		</div>
	{/if}
</div>
