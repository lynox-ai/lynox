<!--
	ChatKeywordCards — the search term lists of this chat (`GET /api/threads/:id/keyword-cards`): terms
	built from the store's catalog that the owner may send to their own DataForSEO account. One card
	per list. Nothing is ticked at first and there is no "select all": only what the owner ticks one by
	one is approved (`POST …/decide`, owner only). On a proposed list the owner may also type own terms;
	the server checks them against the store's catalog (`POST …/typed`) and adds the found ones. Each term sits in its own box, isolated in direction
	and clipped on every side, at most three lines; a longer one is cut with "…" and opens on the card
	itself. A mandate sees the lists, not the approval. No lists: no block at all.
-->
<script lang="ts">
	import { getApiBase } from '../config.svelte.js';
	import { getLocale, t, tf } from '../i18n.svelte.js';
	import { tick, untrack } from 'svelte';
	import { isOwnerSession, isViewerKnown, isViewerUnavailable, loadSettingsViewer } from '../stores/settings-viewer.svelte.js';
	import { type KeywordCardView, type KeywordSettingsAnswer, type KeywordSettingsRead, TYPED_TERMS_MAX, keywordCardRefusalKey, keywordLocationName, keywordToggleLabel, keywordLanguageName, keywordSettingsKnown, nextKeywordSettingsRead, readKeywordCards, type TypedAdded, readTypedTermsResult, splitTypedTerms, typedMissCount, typedResultKeys, type TypedRefusal, typedRefusalText, typedTermsRefusal } from './keyword-cards.js';

	/** `streaming`: whether a run of this chat is going on; when it ends, the lists are read again,
	 *  so a list the run sent shows as sent and a list it proposed shows, without a reload. */
	let { threadId, streaming = false }: { threadId: string; streaming?: boolean } = $props();

	let cards = $state<KeywordCardView[]>([]);
	let failed = $state(false);
	/** What is known about the owner's location and language; only an owner's session ever reads it. */
	let settingsRead = $state<KeywordSettingsRead>({ kind: 'unknown' });
	/** The ticked terms per card, by catalog form. Never filled in for the owner. */
	let ticked = $state<Record<string, string[]>>({});
	/** The refusal shown under a card, as an i18n key. */
	let refusal = $state<Record<string, string>>({});
	let sending = $state<string | null>(null);
	/** The boxes opened to the whole term, by `<card>\u0000<term>`. */
	let opened = $state<Record<string, boolean>>({});
	/** The boxes whose term does not fit three lines, measured in the browser. */
	let cut = $state<Record<string, boolean>>({});
	/** Said once after an approval made here, when the focus is not moved onto the card's line. */
	let announced = $state('');
	/** Per card, the settings reads sent up to its refusal for missing settings: none of them clears it. */
	let missingRefusedAt: Record<string, number> = {};
	/** What the owner typed per card, before it is checked against the catalog. */
	let typedText = $state<Record<string, string>>({});
	/** The card whose typed terms are being checked, or null. */
	let checking = $state<string | null>(null);
	/** Per card, what the last check here added: new catalog forms and new not-in-catalog terms, as the server counted them. */
	let typedResult = $state<Record<string, TypedAdded>>({});
	/** Per card, the refusal of the last check here: its i18n key, and the scopes it names where it has any. */
	let typedRefusal = $state<Record<string, TypedRefusal>>({});
	/** Counts checks and chat switches, so only the check still current writes its answer. */
	let typedRun = 0;

	/** Counts approvals and chat switches, so only the approval still current writes its answer. */
	let approval = 0;
	let asked = 0;
	async function load(id: string): Promise<void> {
		const mine = ++asked;
		try {
			const res = await fetch(`${getApiBase()}/threads/${encodeURIComponent(id)}/keyword-cards`);
			if (mine !== asked) return;
			// No card store (503 without engine.db), a chat the person may not read: no lists, not a failure.
			if (res.status === 404 || res.status === 403 || res.status === 503) { cards = []; failed = false; return; }
			if (!res.ok) { failed = true; return; }
			const body = await res.json().catch(() => null);
			if (mine !== asked) return;
			const next = readKeywordCards(body);
			// Ticks hold only for the list they were made on: a list that changed starts unticked again.
			const seen = new Map(cards.map((c) => [c.id, c.version]));
			ticked = Object.fromEntries(Object.entries(ticked).filter(([id]) => next.some((c) => c.id === id && c.version === seen.get(id))));
			cards = next;
			failed = false;
		} catch {
			if (mine === asked) failed = true;
		}
	}

	let settingsAsked = 0;
	/** The token of the last answer that said what the settings are; an older answer changes nothing. */
	let settingsApplied = 0;
	/** The one place the read state changes: an answer older than the last one that wrote is dropped. */
	function applySettings(mine: number, answer: KeywordSettingsAnswer): void {
		if (mine <= settingsApplied) return;
		const next = nextKeywordSettingsRead(settingsRead, answer);
		// Only an answer that said what the settings are moves the mark; a failure keeps all as it was.
		const wrote = keywordSettingsKnown(next) && next !== settingsRead;
		if (wrote) settingsApplied = mine;
		settingsRead = next;
		// Set now: a refusal that said they were not is no longer true.
		// Only a read sent after the refusal may say so; one sent before it answers an older state.
		if (wrote && next.kind === 'loaded') refusal = Object.fromEntries(Object.entries(refusal).filter(([id, key]) => key !== 'keyword_card.refusal.settings_missing' || mine <= (missingRefusedAt[id] ?? 0)));
	}
	async function loadSettings(): Promise<void> {
		// The settings are the owner's to read; never asked in anyone else's session.
		if (!isOwnerSession()) return;
		const mine = ++settingsAsked;
		try {
			const res = await fetch(`${getApiBase()}/keyword-settings`);
			const body = res.ok ? await res.json().catch(() => undefined) : undefined;
			applySettings(mine, { status: res.status, body });
		} catch {
			// No answer: what was known stays.
			applySettings(mine, null);
		}
	}

	$effect(() => {
		const id = threadId;
		cards = [];
		failed = false;
		ticked = {};
		refusal = {};
		opened = {};
		announced = '';
		// An approval still out belongs to the chat before: its answer touches nothing here.
		approval++;
		sending = null;
		typedRun++;
		checking = null;
		typedText = {};
		typedResult = {};
		typedRefusal = {};
		void load(id);
		void loadSettingsViewer();
		// Back on the page: the lists and the country and language as they are now.
		const again = (): void => { if (document.visibilityState === 'visible') { void load(id); void loadSettings(); } };
		document.addEventListener('visibilitychange', again);
		return () => document.removeEventListener('visibilitychange', again);
	});

	// A run of this chat that ends may have sent a list or proposed one: read the lists again then.
	// Starts from the state at mount, so a run going on when the block appears is read after it ends.
	let wasStreaming: boolean | null = null;
	$effect(() => {
		const now = streaming;
		if (wasStreaming === true && !now) untrack(() => { void load(threadId); });
		wasStreaming = now;
	});

	// Asked once the session is known to be the owner's.
	$effect(() => {
		if (isOwnerSession()) void loadSettings();
	});

	function toggle(card: string, term: string, on: boolean): void {
		const now = ticked[card] ?? [];
		ticked = { ...ticked, [card]: on ? [...now.filter((x) => x !== term), term] : now.filter((x) => x !== term) };
		if (refusal[card] !== undefined) { const { [card]: _, ...rest } = refusal; refusal = rest; }
	}

	async function decide(card: KeywordCardView): Promise<void> {
		const selected = ticked[card.id] ?? [];
		if (selected.length === 0 || sending !== null || checking !== null) return;
		const mine = ++approval;
		const thread = threadId;
		sending = card.id;
		// The country and language this card shows: the server binds the approval to exactly these
		// and refuses it when they changed since. None shown, none sent.
		const shown = settingsRead.kind === 'loaded' ? { locationCode: settingsRead.settings.locationCode, languageCode: settingsRead.settings.languageCode } : undefined;
		try {
			const res = await fetch(`${getApiBase()}/threads/${encodeURIComponent(thread)}/keyword-cards/${encodeURIComponent(card.id)}/decide`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ version: card.version, selected, ...(shown === undefined ? {} : { shown }) }),
			});
			const body = (await res.json().catch(() => null)) as { code?: unknown } | null;
			if (mine !== approval) {
				// Back in the same chat since: a list read while the approval was out may show it undecided.
				// Only a refusal (4xx) left the list as it was.
				if (threadId === thread && !(res.status >= 400 && res.status < 500)) void load(thread);
				return;
			}
			if (!res.ok) {
				refusal = { ...refusal, [card.id]: keywordCardRefusalKey(res.status, body?.code) };
				// A list that changed or was decided elsewhere is shown as it is now.
				if (body?.code === 'stale' || body?.code === 'checksum') void load(threadId);
				// Set or changed in another tab in the meantime: the line shows what the server holds now.
				if (body?.code === 'settings_missing') { missingRefusedAt = { ...missingRefusedAt, [card.id]: settingsAsked }; void loadSettings(); }
				if (body?.code === 'settings_changed') void loadSettings();
				return;
			}
			const inCard = focusInCard(card.id);
			await load(threadId);
			if (mine === approval) await settle(card.id, inCard);
		} catch {
			if (mine === approval) refusal = { ...refusal, [card.id]: 'keyword_card.refusal.other' };
			// No answer, so it may have been decided: back in its chat, the list is read again.
			else if (threadId === thread) void load(thread);
		} finally {
			if (mine === approval) sending = null;
		}
	}

	function setTyped(card: string, text: string): void {
		typedText = { ...typedText, [card]: text };
		if (typedRefusal[card] !== undefined) { const { [card]: _, ...rest } = typedRefusal; typedRefusal = rest; }
	}

	/**
	 * The owner's typed terms, checked against the store's catalog (`POST …/typed`, owner only): found
	 * ones join the card's terms to tick, the rest is listed as not in the catalog read. The ticks made
	 * before stay, since the card only gains terms.
	 */
	async function checkTyped(card: KeywordCardView): Promise<void> {
		const terms = splitTypedTerms(typedText[card.id] ?? '');
		if (terms.length === 0 || terms.length > TYPED_TERMS_MAX || checking !== null || sending !== null) return;
		const mine = ++typedRun;
		const thread = threadId;
		checking = card.id;
		{ const { [card.id]: _r, ...rest } = typedResult; typedResult = rest; }
		{ const { [card.id]: _f, ...rest } = typedRefusal; typedRefusal = rest; }
		try {
			const res = await fetch(`${getApiBase()}/threads/${encodeURIComponent(thread)}/keyword-cards/${encodeURIComponent(card.id)}/typed`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ version: card.version, terms }),
			});
			const body: unknown = await res.json().catch(() => null);
			if (mine !== typedRun) return;
			if (!res.ok) {
				const code = typeof body === 'object' && body !== null ? (body as Record<string, unknown>)['code'] : undefined;
				typedRefusal = { ...typedRefusal, [card.id]: typedTermsRefusal(res.status, body) };
				// A list that changed or was decided elsewhere is shown as it is now.
				if (code === 'stale') void load(thread);
				return;
			}
			const result = readTypedTermsResult(body);
			if (result === null) {
				typedRefusal = { ...typedRefusal, [card.id]: { key: 'keyword_card.typed.refusal.other' } };
				void load(thread);
				return;
			}
			// The card as the check left it, so its ticks hold for the version it has now.
			cards = cards.map((c) => (c.id === result.card.id ? result.card : c));
			typedResult = { ...typedResult, [card.id]: result.added };
			typedText = { ...typedText, [card.id]: '' };
			void load(thread);
		} catch {
			if (mine === typedRun) typedRefusal = { ...typedRefusal, [card.id]: { key: 'keyword_card.typed.refusal.other' } };
		} finally {
			if (mine === typedRun) checking = null;
		}
	}

	/** Whether the focus is on this card, or nowhere (it fell to the page with a button that went). */
	function focusInCard(id: string): boolean {
		const at = document.activeElement;
		if (at === null || at === document.body) return true;
		return at.closest<HTMLElement>('[data-keyword-card]')?.dataset['keywordCard'] === id;
	}

	/**
	 * After an approval made here: the focus that was on the card moves onto its approved line, which
	 * a screen reader then reads; a focus elsewhere (the chat input) stays, and the line is said once.
	 */
	async function settle(id: string, inCard: boolean): Promise<void> {
		await tick();
		const node = [...document.querySelectorAll<HTMLElement>('[data-keyword-card]')].find((n) => n.dataset['keywordCard'] === id);
		const line = node?.querySelector<HTMLElement>('[data-keyword-card-sent-count]') ?? null;
		if (line === null) return;
		if (inCard && focusInCard(id)) line.focus();
		else announced = line.textContent ?? '';
	}

	/** The box of a term, open or not. */
	const BOX = 'max-w-full overflow-hidden [contain:paint] isolate [unicode-bidi:isolate] text-sm leading-5 [overflow-wrap:anywhere] break-normal whitespace-normal';
	/** Closed: at most three lines, cut with a visible "…". */
	const BOX_CUT = '[display:-webkit-box] [-webkit-box-orient:vertical] [-webkit-line-clamp:3] max-h-[3.75rem]';
	/** Open: only the three-line limit falls. */
	const BOX_OPEN = 'block [-webkit-line-clamp:unset] max-h-none';
	const boxKey = (card: string, term: string): string => `${card}\u0000${term}`;

	/** Marks a box whose term needs more than three lines, so it gets its "…" and its button. */
	function measure(node: HTMLElement, key: string) {
		let current = key;
		const check = (): void => {
			if (opened[current]) return;
			const over = node.scrollHeight > node.clientHeight + 1;
			if ((cut[current] ?? false) !== over) cut = { ...cut, [current]: over };
		};
		const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(check);
		observer?.observe(node);
		queueMicrotask(check);
		return {
			update(next: string) { current = next; queueMicrotask(check); },
			destroy() { observer?.disconnect(); },
		};
	}

	/** Where the owner sets the country and language. */
	const SETTINGS_PAGE = '/app/settings/search-terms';

	/** Anyone not known to be the owner (a mandate, a session not yet or never read): told about the owner, not addressed as one. */
	const reader = (): boolean => !isOwnerSession();

	const dateOf = (iso: string | null): string => {
		if (iso === null) return '';
		const d = new Date(iso);
		return Number.isNaN(d.getTime()) ? '' : d.toLocaleString(getLocale(), { day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' });
	};
</script>

{#snippet termBox(card: string, term: string)}
	{@const key = boxKey(card, term)}
	<!-- One term per box: isolated in direction, clipped on every side so no mark or overlay draws over
	     a neighbour or the button beside it, at most three lines with a visible "…". Open, only the
	     three-line limit falls; the isolation and the clipping stay. -->
	<span class={`${BOX} ${opened[key] === true ? BOX_OPEN : BOX_CUT}`} use:measure={key} title={term} data-keyword-term-box data-keyword-term-open={opened[key] === true}><bdi dir="auto" class="[unicode-bidi:isolate]">{term}</bdi></span>
{/snippet}

{#snippet termMore(card: string, term: string)}
	{@const key = boxKey(card, term)}
	{#if cut[key] === true || opened[key] === true}
		<button type="button" class="mt-0.5 text-xs underline text-accent hover:opacity-80"
			aria-expanded={opened[key] === true}
			aria-label={keywordToggleLabel(t(opened[key] === true ? 'keyword_card.term_less' : 'keyword_card.term_more'), term)}
			onclick={() => { opened = { ...opened, [key]: !(opened[key] === true) }; }}
			data-keyword-term-toggle>{t(opened[key] === true ? 'keyword_card.term_less' : 'keyword_card.term_more')}</button>
	{/if}
{/snippet}

<!-- Says an approval made here when the focus stays elsewhere; nothing else is ever put in it, so
     opening a chat or switching language reads nothing out. -->
<p class="sr-only" role="status" data-keyword-card-announce>{announced}</p>
{#if failed}
	<p class="max-w-3xl lg:max-w-4xl xl:max-w-5xl mx-auto mb-2 text-[13px] md:text-xs text-text-muted" role="status" data-keyword-cards-error>{t('keyword_card.load_error')}</p>
{/if}
{#if cards.length > 0}
	<section class="max-w-3xl lg:max-w-4xl xl:max-w-5xl mx-auto mb-2 max-h-[50vh] overflow-y-auto space-y-2" aria-label={t('keyword_card.title')} data-keyword-cards>
		{#each cards as card (card.id)}
			{@const chosen = ticked[card.id] ?? []}
			{@const empty = card.state === 'proposed' && card.accepted.length === 0}
			<div class="rounded-[var(--radius-sm)] border border-border bg-bg px-3 py-2 space-y-2" data-keyword-card={card.id} data-keyword-card-state={card.state}>
				<div>
					<h2 class="text-sm font-medium">{t(card.state === 'proposed' ? 'keyword_card.title' : card.state === 'decided' ? 'keyword_card.decided_title' : 'keyword_card.consumed_title')}{#if card.state !== 'proposed' && dateOf(card.state === 'decided' ? card.decidedAt : card.consumedAt)}{` · ${dateOf(card.state === 'decided' ? card.decidedAt : card.consumedAt)}`}{/if}</h2>
					{#if card.state === 'proposed'}
						<!-- No terms proposed: nothing goes out, so only the heading and why stay. -->
						{#if !empty}<p class="text-[13px] md:text-xs text-text-muted" data-keyword-card-sub>{t(reader() ? 'keyword_card.sub_reader' : 'keyword_card.sub')}</p>{/if}
					{:else}
						<p class="mt-2.5 py-1 text-[13px] md:text-xs text-text-muted" tabindex="-1" data-keyword-card-sent-count>{tf(card.state === 'decided' ? (reader() ? 'keyword_card.decided_sub_reader' : 'keyword_card.decided_sub') : (reader() ? 'keyword_card.consumed_sub_reader' : 'keyword_card.consumed_sub'), { n: String(card.decided?.length ?? 0), total: String(card.accepted.length) })}</p>
					{/if}
				</div>

				{#if card.nothingPublic}
					<p class="text-[13px] md:text-xs" role="status" data-keyword-card-nothing-public>{t('keyword_card.nothing_public')}</p>
				{:else if empty && card.notInCatalog.length === 0}
					<p class="text-[13px] md:text-xs" role="status" data-keyword-card-no-terms>{t('keyword_card.no_terms')}</p>
				{/if}
				{#if card.truncatedProducts !== null && !(empty && card.nothingPublic)}
					<p class="text-[13px] md:text-xs text-text-muted" data-keyword-card-truncated>{tf('keyword_card.truncated', { n: String(card.truncatedProducts) })}</p>
				{/if}

				{#if card.state === 'proposed'}
					{#if card.accepted.length > 0}
						<ul class="space-y-1.5" data-keyword-card-terms>
							{#each card.accepted as term, i (term.term)}
								<li class="flex items-start gap-2">
									<input type="checkbox" class="mt-1 shrink-0" id={`kw-${card.id}-${i}`}
										checked={chosen.includes(term.term)}
										disabled={!isOwnerSession() || sending !== null || checking !== null}
										onchange={(e) => toggle(card.id, term.term, (e.currentTarget as HTMLInputElement).checked)}
										data-keyword-term-check={term.term} />
									<div class="min-w-0 flex-1 flex flex-col items-start">
										<label class="max-w-full" for={`kw-${card.id}-${i}`}>{@render termBox(card.id, term.term)}</label>
										{@render termMore(card.id, term.term)}
									</div>
								</li>
							{/each}
						</ul>
					{/if}
				{:else if card.decided !== null}
					<ul class="space-y-1.5" data-keyword-card-decided>
						{#each card.decided as term (term)}
							<li class="min-w-0 flex flex-col items-start">{@render termBox(card.id, term)}{@render termMore(card.id, term)}</li>
						{/each}
					</ul>
				{/if}

				{#if card.state === 'proposed' && card.notInCatalog.length > 0}
					<div data-keyword-card-not-in-catalog>
						<p class="text-[13px] md:text-xs text-text-muted">{t('keyword_card.not_in_catalog')}</p>
						<ul class="mt-1 space-y-1.5">
							{#each card.notInCatalog as term, i (i)}
								<li class="min-w-0 flex flex-col items-start text-text-muted">{@render termBox(card.id, term)}{@render termMore(card.id, term)}</li>
							{/each}
						</ul>
					</div>
				{/if}

				{#if card.state === 'proposed' && !card.nothingPublic && isOwnerSession()}
					{@const typedTerms = splitTypedTerms(typedText[card.id] ?? '')}
					<!-- The owner's own terms: checked against the store's catalog on the server; found ones
					     join the terms above, the rest is listed as not in the catalog read. Owner only, and
					     not where the store has nothing public: there no term can be found. -->
					<div class="space-y-1.5" data-keyword-card-typed>
						<label class="block text-[13px] md:text-xs font-medium" for={`kw-typed-${card.id}`}>{t('keyword_card.typed.title')}</label>
						<p class="text-[13px] md:text-xs text-text-muted" id={`kw-typed-hint-${card.id}`}>{t('keyword_card.typed.hint')}</p>
						<textarea id={`kw-typed-${card.id}`} rows="3" aria-describedby={`kw-typed-hint-${card.id}`}
							class="w-full rounded-[var(--radius-sm)] border border-border bg-bg px-2 py-1 text-sm"
							value={typedText[card.id] ?? ''}
							disabled={checking !== null}
							oninput={(e) => setTyped(card.id, (e.currentTarget as HTMLTextAreaElement).value)}
							data-keyword-card-typed-input></textarea>
						{#if typedTerms.length > TYPED_TERMS_MAX}
							<p class="text-[13px] md:text-xs text-danger" role="alert" data-keyword-card-typed-too-many>{tf('keyword_card.typed.too_many', { n: String(typedTerms.length) })}</p>
						{/if}
						<button type="button" class="rounded-[var(--radius-sm)] border border-border px-3 py-1.5 text-sm disabled:opacity-50"
							disabled={typedTerms.length === 0 || typedTerms.length > TYPED_TERMS_MAX || checking !== null || sending !== null}
							onclick={() => void checkTyped(card)}
							data-keyword-card-typed-check>{t(checking === card.id ? 'keyword_card.typed.checking' : 'keyword_card.typed.check')}</button>
						{#if typedResult[card.id] !== undefined}
							{@const added = typedResult[card.id]!}
							{@const keys = typedResultKeys(added)}
							<p class="text-[13px] md:text-xs text-text-muted" role="status" data-keyword-card-typed-result>{tf(keys.line, { found: String(added.found), missing: String(typedMissCount(added)) })}{#if keys.rest !== null}<span class="ms-1" data-keyword-card-typed-rest>{t(keys.rest)}</span>{/if}</p>
						{/if}
						{#if typedRefusal[card.id] !== undefined}
							<p class="text-[13px] md:text-xs text-danger" role="alert"><span data-keyword-card-typed-refusal>{typedRefusalText(typedRefusal[card.id]!, t, tf)}</span></p>
						{/if}
					</div>
				{/if}

				{#if card.state === 'proposed' && !empty}
					<p class="text-[13px] md:text-xs text-text-muted" data-keyword-card-account-note>{t(reader() ? 'keyword_card.account_note_reader' : 'keyword_card.account_note')}</p>
					{#if isOwnerSession()}
						{#if settingsRead.kind === 'loaded'}
							<p class="text-[13px] md:text-xs text-text-muted"><span data-keyword-card-settings>{tf('keyword_card.settings', { location: keywordLocationName(settingsRead.settings.locationCode, getLocale()), language: keywordLanguageName(settingsRead.settings.languageCode, getLocale()) })}</span> <a href={SETTINGS_PAGE} class="underline text-accent hover:opacity-80" data-keyword-card-settings-change>{t('keyword_card.settings_change')}</a></p>
						{:else if settingsRead.kind === 'absent' && refusal[card.id] !== 'keyword_card.refusal.settings_missing'}
							<!-- Once the approval was refused for it, the refusal says the same: not twice. -->
							<p class="text-[13px] md:text-xs text-text-muted"><span data-keyword-card-settings-missing>{t('keyword_card.settings_missing_note')}</span> <a href={SETTINGS_PAGE} class="underline text-accent hover:opacity-80" data-keyword-card-settings-link>{t('keyword_card.settings_link')}</a></p>
						{/if}
						<div class="flex flex-wrap items-center gap-x-3 gap-y-1">
							<button type="button" class="rounded-[var(--radius-sm)] bg-accent px-3 py-1.5 text-sm text-white disabled:opacity-50"
								disabled={chosen.length === 0 || sending !== null || checking !== null}
								onclick={() => void decide(card)}
								data-keyword-card-approve>{t('keyword_card.approve')}</button>
							<span class="text-[13px] md:text-xs text-text-muted" role="status" data-keyword-card-count>{chosen.length === 0 ? t('keyword_card.count_none') : tf('keyword_card.count', { n: String(chosen.length) })}</span>
						</div>
						{#if refusal[card.id] !== undefined}
							<p class="text-[13px] md:text-xs text-danger" role="alert"><span data-keyword-card-refusal>{t(refusal[card.id]!)}</span> {#if refusal[card.id] === 'keyword_card.refusal.settings_missing'}<a href={SETTINGS_PAGE} class="underline text-accent hover:opacity-80" data-keyword-card-settings-link>{t('keyword_card.settings_link')}</a>{/if}</p>
						{/if}
					{:else if isViewerUnavailable()}
						<!-- Whose session this is could not be read: the boxes stay off, and this says why. -->
						<p class="text-[13px] md:text-xs text-text-muted" role="status" data-keyword-card-viewer-unknown>{t('keyword_card.viewer_unknown')}</p>
					{:else if isViewerKnown()}
						<!-- Known and not the owner (a mandate, or a login without the owner's rights): told who approves. -->
						<p class="text-[13px] md:text-xs text-text-muted" data-keyword-card-owner-only>{t('keyword_card.owner_only')}</p>
					{/if}
				{/if}
			</div>
		{/each}
	</section>
{/if}

