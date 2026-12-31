<!--
	The owner's view of the actor trail: what people with delegated access did on this instance,
	one entry per run, step or event, never content. It reads `GET /api/access-trail`, owner only;
	a helper's session gets the refusal and sees a line saying so.

	A status comes from the engine (audit-trail-view.ts); this view names it and never derives one.
	A plan run whose rows carry no key shows "–" for its targets: no number, not even 0.
-->
<script lang="ts">
	import { getApiBase } from '../config.svelte.js';
	import { t, tf, getLocale } from '../i18n.svelte.js';
	import { foldInterfacePolls } from '../access-trail-fold.js';
	import { readWord, routeText, bulkRead, BULK_READ_ACTION, CATALOG_READ_ACTION } from '../access-trail-words.js';
	import { stepWord } from '../access-trail-step-words.js';
	import { bulkImageName } from './bulk-runs.js';

	type Status = 'running' | 'done' | 'halted' | 'ended' | 'refused' | 'failed' | 'interrupted' | 'review';
	type Note = 'awaits-answer' | 'awaits-approval' | 'question-open' | 'approval-expired' | 'approval-rejected' | 'send-unknown' | 'no-result';
	interface Person { email: string | null; display: string | null; mandateId: string | null }
	interface Targets { written: number; failed: number; atLeast: boolean }
	interface Step { kind: 'step'; id: string; action: string; target: string | null; at: string; person: Person; status: Status | null; note?: Note; decidedBy?: string | null; unnamed?: true }
	/** `auto`: a read on a route the person's web UI polls by itself, marked by the engine (row 1034). */
	/** `name`: what the read was about (a chat's title, a mail's subject …), resolved by the engine when this page was read.
	 *  `image`: an image read of a bulk run, where the image sits among its product's images; named as the target list names it. */
	interface Event { kind: 'event'; id: string; action: string; target: string | null; phase: string; at: string; person: Person; auto?: true; count?: number; until?: string; name?: string; runId?: string; image?: { n: number; of?: number; shared?: true } }
	interface PlanRun { kind: 'plan'; run?: 'plan' | 'workflow'; id: string; key: string | null; trigger: string | null; startedBy: 'schedule' | 'hand' | null; at: string; person: Person; status: Status | null; writeSteps: number | null; entries: Array<Step | Event> }
	interface BulkRun { kind: 'bulk'; id: string; runId: string; action: string; host: string | null; store?: 'files' | 'data_store' | null; at: string; person: Person; status: Status | null; planned: boolean; windows: number; targets: Targets }
	type Entry = PlanRun | BulkRun | Step | Event;

	/** What a read was about, as the line shows it: an image of a bulk run in the target list's words
	 *  („<Produkt> · Bild 2 von 3“), anything else by its name. */
	function shownName(e: Event): string | undefined {
		return e.image !== undefined ? bulkImageName(e.name, e.image, { tf }) : e.name;
	}

	const PERIODS = { all: null, '1d': 86_400_000, '7d': 7 * 86_400_000, '30d': 30 * 86_400_000 } as const;
	type Period = keyof typeof PERIODS;
	const MANDATE_TAG_PREFIX = 'mandate:';

	let entries = $state<Entry[]>([]);
	let before = $state<number | null>(null);
	/** False once a page said it could not hold every entry whole. */
	let complete = $state(true);
	let phase = $state<'loading' | 'ready' | 'error' | 'owner-only'>('loading');
	let loadingOlder = $state(false);
	let olderFailed = $state(false);
	let person = $state('');
	let period = $state<Period>('all');

	type Page = { entries: Entry[]; before: number | null; complete?: boolean };
	async function fetchPage(beforeId: number | null): Promise<Page | 'owner-only'> {
		const q = beforeId === null ? '' : `?before=${String(beforeId)}`;
		const res = await fetch(`${getApiBase()}/access-trail${q}`);
		if (res.status === 403) return 'owner-only';
		if (!res.ok) throw new Error(`HTTP ${String(res.status)}`);
		return (await res.json()) as Page;
	}

	async function load(): Promise<void> {
		phase = 'loading';
		try {
			const page = await fetchPage(null);
			if (page === 'owner-only') { phase = 'owner-only'; return; }
			entries = page.entries;
			before = page.before;
			complete = page.complete !== false;
			phase = 'ready';
		} catch {
			phase = 'error';
		}
	}

	async function loadOlder(): Promise<void> {
		if (before === null || loadingOlder) return;
		loadingOlder = true;
		olderFailed = false;
		try {
			const page = await fetchPage(before);
			if (page === 'owner-only') { phase = 'owner-only'; return; }
			// A page holds its entries whole, so one that crosses the edge comes again: keep it once.
			// After a page that was not complete, the copy that comes again may be the whole one.
			const again = new Map(page.entries.map((e) => [e.id, e] as const));
			const kept = complete ? entries : entries.map((e) => again.get(e.id) ?? e);
			const held = new Set(kept.map((e) => e.id));
			entries = [...kept, ...page.entries.filter((e) => !held.has(e.id))];
			before = page.before;
			if (page.complete === false) complete = false;
		} catch {
			// What is on screen stays; only the older page is missing.
			olderFailed = true;
		} finally {
			loadingOlder = false;
		}
	}

	$effect(() => { void load(); });

	function personKey(p: Person): string {
		return p.mandateId ?? p.email ?? p.display ?? '';
	}
	function personName(p: Person): string {
		return p.display ?? p.email ?? '–';
	}

	const people = $derived.by(() => {
		const seen = new Map<string, string>();
		for (const e of entries) {
			const k = personKey(e.person);
			if (k !== '' && !seen.has(k)) seen.set(k, personName(e.person));
		}
		return [...seen].map(([key, name]) => ({ key, name }));
	});

	const shown = $derived.by(() => {
		const span = PERIODS[period];
		const since = span === null ? null : Date.now() - span;
		return entries.filter((e) =>
			(person === '' || personKey(e.person) === person)
			&& (since === null || Date.parse(e.at) >= since));
	});

	// After the filters: a group holds only what they show (ux U-047).
	const items = $derived(foldInterfacePolls(shown, (e) => personKey(e.person)));

	/**
	 * "{from}–{to}" of a group; the date once when both ends fall on the same day, and one time when
	 * both fall in the same second (U-306 N1), as they are shown to the second.
	 */
	function span(from: string, to: string): string {
		const a = new Date(from);
		const b = new Date(to);
		if (Number.isNaN(a.getTime()) || Number.isNaN(b.getTime())) return `${from}–${to}`;
		const locale = getLocale() === 'de' ? 'de-CH' : 'en-GB';
		if (Math.floor(a.getTime() / 1000) === Math.floor(b.getTime() / 1000)) return a.toLocaleString(locale);
		const sameDay = a.toDateString() === b.toDateString();
		return `${a.toLocaleString(locale)}–${sameDay ? b.toLocaleTimeString(locale) : b.toLocaleString(locale)}`;
	}

	function when(at: string): string {
		const d = new Date(at);
		return Number.isNaN(d.getTime()) ? at : d.toLocaleString(getLocale() === 'de' ? 'de-CH' : 'en-GB');
	}
	function statusText(s: Status | null): string {
		return t(`access_trail.status.${s ?? 'unknown'}`);
	}
	/** The engine's action of the row a revoked grant leaves (`MANDATE_REVOKED_ACTION`, audit-log.ts). */
	const REVOKED_ACTION = 'mandate:revoke';
	/** A refused reveal of a secret whose route answers a mandate a plain status: said as such. */
	const REFUSED_REVEALS: Readonly<Record<string, string>> = {
		'GET /api/vault/key': 'access_trail.refused_reveal_vault_key',
		'GET /api/auth/token': 'access_trail.refused_reveal_token',
	};
	function isRevoke(e: Step | Event): boolean {
		return e.kind === 'event' && e.action === REVOKED_ACTION;
	}
	/** The word of a read's route (U-306 B1(c)), or null when the route has none. */
	function wordText(action: string): string | null {
		const word = readWord(action);
		if (word === null) return null;
		return 'key' in word ? t(word.key) : tf('access_trail.read.settings', { page: t(word.settings) });
	}
	function refusedText(e: Event): string {
		// A HEAD is the GET route without the body: a refused reveal stays the attempted reveal it was.
		const reveal = REFUSED_REVEALS[e.action.startsWith('HEAD ') ? `GET ${e.action.slice('HEAD '.length)}` : e.action];
		if (reveal !== undefined && e.target?.endsWith('?reveal=true') === true) return t(reveal);
		const word = wordText(e.action);
		return word === null ? t('access_trail.refused') : tf('access_trail.refused_word', { word });
	}
	/** Any read of a bulk run: its kind says so, with or without a word. */
	function isBulkRead(e: Step | Event): boolean {
		return e.kind === 'event' && e.phase === 'read' && e.action === BULK_READ_ACTION;
	}
	/** A read of the shop's catalog for search terms: its own kind, never a bulk run's. */
	function isCatalogRead(e: Step | Event): boolean {
		return e.kind === 'event' && e.phase === 'read' && e.action === CATALOG_READ_ACTION;
	}
	/** A bulk run's read, said in words with its host; its route, form and key are the technical details. */
	function bulkOf(e: Step | Event): ReturnType<typeof bulkRead> {
		return e.kind === 'event' && e.phase === 'read' ? bulkRead(e.action, e.target) : null;
	}
	/** A step's word: what was done and where; the raw identifier stays beside it. */
	function stepText(s: Step): string {
		const w = stepWord(s.action, s.target, s.note);
		const key = `access_trail.step.${w.key}`;
		return w.n === undefined ? t(key) : tf(key, { n: w.n, by: t(`access_trail.step.by_${w.by ?? 'unknown'}`) });
	}
	/** The word after the kind: a read's or a step's; a refusal carries its word in its kind already. */
	function eventWord(e: Step | Event): string | null {
		if (e.kind === 'step') return stepText(e);
		const bulk = bulkOf(e);
		if (bulk !== null) return t(bulk.key);
		return e.phase === 'read' ? wordText(e.action) : null;
	}
	/** The route, cut after each `/`, `?`, `&` and `=`, so a narrow screen breaks it there and not inside a name. */
	function routePieces(e: Step | Event): string[] {
		// A bulk read without a word shows its row as it is: the kind already says where it came from.
		const text = (isBulkRead(e) || isCatalogRead(e)) && bulkOf(e) === null && e.target !== null ? e.target : routeText(e.action, e.target);
		return text.split(/(?<=[/?&=])/);
	}
	function kindText(e: Entry): string {
		if (e.kind === 'event') {
			if (e.action === REVOKED_ACTION) return t('access_trail.revoked');
			if (e.phase === 'refused') return refusedText(e);
			if (isBulkRead(e)) return t('access_trail.kind_bulk_read');
			if (isCatalogRead(e)) return t('access_trail.kind_catalog_read');
			return t(e.phase === 'read' ? 'access_trail.kind_read' : 'access_trail.kind_event');
		}
		// A workflow run started in a chat (660b) is a run like a plan's, without a trigger.
		if (e.kind === 'plan' && e.run === 'workflow') return t('access_trail.kind_workflow');
		return t(`access_trail.kind_${e.kind}`);
	}
	function targetsText(x: Targets): string {
		const vars = { written: String(x.written), failed: String(x.failed) };
		return tf(x.atLeast ? 'access_trail.targets_at_least' : 'access_trail.targets', vars);
	}
	function decidedByText(by: string | null | undefined): string | null {
		if (by === undefined || by === null) return null;
		if (by === 'owner') return t('access_trail.decided_by_owner');
		if (by.startsWith(MANDATE_TAG_PREFIX)) return tf('access_trail.decided_by', { who: by.slice(MANDATE_TAG_PREFIX.length) });
		return null;
	}
	function noteText(s: Step): string | null {
		if (s.note === undefined) return null;
		if (s.note !== 'approval-rejected') return t(`access_trail.note.${s.note}`);
		// Who did not approve stands next to "not approved", not after "not sent": the person sent nothing.
		const by = decidedByText(s.decidedBy);
		return by === null ? t('access_trail.note.approval-rejected_unnamed') : tf('access_trail.note.approval-rejected', { by });
	}
</script>

{#snippet route(e: Step | Event)}
	<span class="font-mono text-xs text-text-subtle min-w-0 [overflow-wrap:anywhere]" data-route>{#each routePieces(e) as piece, i (i)}{piece}<wbr />{/each}</span>
{/snippet}

{#snippet details(e: Step | Event)}
	<details class="basis-full" data-technical>
		<summary class="text-xs text-text-subtle cursor-pointer">{t('access_trail.technical_details')}</summary>
		<div class="pt-1">{@render route(e)}</div>
	</details>
{/snippet}

{#snippet line(e: Step | Event)}
	{@const word = eventWord(e)}
	{@const bulk = bulkOf(e)}
	<div class="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-sm" data-entry-kind={e.kind}>
		<span class="text-xs text-text-subtle tabular-nums">{when(e.at)}</span>
		<span class="text-text-muted">{kindText(e)}</span>
		{#if word !== null}<span data-word>{word}</span>{/if}
		{#if e.kind === 'event' && shownName(e) !== undefined}<span class="text-text-muted min-w-0 [overflow-wrap:anywhere]" data-name>{shownName(e)}</span>{/if}
		{#if bulk !== null}{#if bulk.host !== null}<span class="text-xs text-text-muted" data-host>{bulk.host}</span>{/if}
		{:else if !isRevoke(e)}{@render route(e)}{/if}
		{#if e.kind === 'event' && e.count !== undefined}<span class="text-xs text-text-muted" data-poll-day>{e.count === 1 ? tf('access_trail.poll_day_one', { time: when(e.at) }) : tf('access_trail.poll_day', { n: String(e.count), time: when(e.until ?? e.at) })}</span>{/if}
		{#if e.kind === 'step'}
			{#if e.unnamed === true}<span class="text-xs text-warning" data-unnamed>{t('access_trail.target_unnamed')}</span>{/if}
			<span class="text-xs" data-status>{statusText(e.status)}</span>
			{#if e.note !== undefined}<span class="text-xs text-text-muted" data-note>{noteText(e)}</span>{/if}
		{/if}
		{#if bulk !== null}{@render details(e)}{/if}
	</div>
{/snippet}

<div class="space-y-6 max-w-3xl mx-auto p-4">
	<a href="/app/settings" class="text-xs text-text-subtle hover:text-text transition-colors">&larr; {t('account.back_to_settings')}</a>
	<header>
		<h1 class="text-2xl font-semibold mb-1">{t('settings.account.access_trail')}</h1>
		<!-- Who the entries are of means nothing to a person who may not read them (U-306 B5). -->
		{#if phase !== 'owner-only'}<p class="text-sm text-text-muted">{t('settings.account.access_trail_desc')}</p>{/if}
	</header>

	{#if phase === 'loading'}
		<p class="text-sm text-text-muted">{t('access_trail.loading')}</p>
	{:else if phase === 'owner-only'}
		<p class="text-sm text-text-muted" data-state="owner-only">{t('access_trail.owner_only')}</p>
	{:else if phase === 'error'}
		<div class="space-y-2" data-state="error">
			<p class="text-sm text-danger">{t('access_trail.error')}</p>
			<button type="button" onclick={load} class="px-3 py-1.5 text-sm border border-border rounded hover:bg-accent/5">{t('access_trail.retry')}</button>
		</div>
	{:else if entries.length === 0}
		<p class="text-sm text-text-muted" data-state="empty">{t('access_trail.empty')}</p>
	{:else}
		<div class="flex flex-wrap gap-4 text-sm">
			<label class="flex items-center gap-2">
				<span class="text-text-muted">{t('access_trail.filter_person')}</span>
				<select bind:value={person} class="border border-border rounded px-2 py-1 bg-bg" data-filter="person">
					<option value="">{t('access_trail.filter_person_all')}</option>
					{#each people as p (p.key)}<option value={p.key}>{p.name}</option>{/each}
				</select>
			</label>
			<label class="flex items-center gap-2">
				<span class="text-text-muted">{t('access_trail.filter_period')}</span>
				<select bind:value={period} class="border border-border rounded px-2 py-1 bg-bg" data-filter="period">
					{#each Object.keys(PERIODS) as k (k)}<option value={k}>{t(`access_trail.period_${k}`)}</option>{/each}
				</select>
			</label>
		</div>
		{#if before !== null}
			<!-- Both filters choose among the loaded pages only: while an older one exists, a period
			     or a person may have entries the selection does not show. -->
			<p class="text-xs text-text-muted" data-state="filter-partial">{t('access_trail.filter_partial')}</p>
		{/if}

		{#if shown.length === 0}
			<p class="text-sm text-text-muted" data-state="empty-filtered">{t('access_trail.empty_filtered')}</p>
		{:else}
			<!-- The legend explains a group, so it stands only where the list shows one. -->
			{#if items.some((i) => i.kind === 'polls')}
				<p class="text-xs text-text-muted" data-legend="interface-polls">{t('access_trail.polls_legend')}</p>
			{/if}
			<ul class="divide-y divide-border border-y border-border" aria-label={t('settings.account.access_trail')}>
				{#each items as item (item.kind === 'entry' ? item.entry.id : item.id)}
					{#if item.kind === 'repeat'}
					{@const first = item.entries[0]!}
					{@const word = eventWord(first)}
					{@const bulk = bulkOf(first)}
					<li class="py-3 space-y-1" data-entry-kind="repeat">
						<div class="flex flex-wrap items-baseline gap-x-3 gap-y-1">
							<span class="text-sm font-medium">{personName(first.person)}</span>
							{#if first.person.email && first.person.display}<span class="text-xs text-text-subtle">{first.person.email}</span>{/if}
						</div>
						<details>
							<summary class="text-sm cursor-pointer" data-repeat-summary>
								<span class="text-text-muted">{kindText(first)}</span>
								<span class="ml-2">{tf('access_trail.repeat', { word: word ?? routePieces(first).join(''), n: String(item.entries.length), span: span(item.from, item.to) })}</span>
								{#if shownName(first) !== undefined}<span class="ml-2 text-text-muted" data-name>{shownName(first)}</span>{/if}
								{#if bulk !== null}{#if bulk.host !== null}<span class="ml-2 text-xs text-text-muted" data-host>{bulk.host}</span>{/if}
								{:else if word !== null}<span class="ml-2">{@render route(first)}</span>{/if}
							</summary>
							<div class="space-y-1 pt-1 pl-4">
								{#each item.entries as r (r.id)}{@render line(r)}{/each}
							</div>
						</details>
					</li>
					{:else if item.kind === 'polls'}
					<li class="py-3 space-y-1" data-entry-kind="polls">
						<div class="flex flex-wrap items-baseline gap-x-3 gap-y-1">
							<span class="text-sm font-medium">{personName(item.entries[0]!.person)}</span>
							{#if item.entries[0]!.person.email && item.entries[0]!.person.display}<span class="text-xs text-text-subtle">{item.entries[0]!.person.email}</span>{/if}
						</div>
						<details>
							<summary class="text-sm text-text-muted cursor-pointer" data-polls-summary>{tf('access_trail.polls_many', { n: String(item.reads), span: span(item.from, item.to) })}</summary>
							<div class="space-y-1 pt-1 pl-4">
								{#each item.entries as p (p.id)}{@render line(p)}{/each}
							</div>
						</details>
					</li>
					{:else}
					{@const e = item.entry}
					<li class="py-3 space-y-1" data-entry-kind={e.kind}>
						<div class="flex flex-wrap items-baseline gap-x-3 gap-y-1">
							<span class="text-sm font-medium">{personName(e.person)}</span>
							{#if e.person.email && e.person.display}<span class="text-xs text-text-subtle">{e.person.email}</span>{/if}
						</div>
						{#if e.kind === 'plan'}
							<div class="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-sm">
								<span class="text-xs text-text-subtle tabular-nums">{when(e.at)}</span>
								<span class="text-text-muted">{kindText(e)}</span>
								{#if e.trigger}<span class="font-mono text-xs break-all">{e.trigger}</span>{/if}
								{#if e.startedBy}<span class="text-xs text-text-muted">{t(`access_trail.started_${e.startedBy}`)}</span>{/if}
								<span class="text-xs" data-status>{statusText(e.status)}</span>
								<span class="text-xs text-text-muted" data-targets>{e.writeSteps === null ? t('access_trail.targets_none') : e.writeSteps === 1 ? t('access_trail.write_steps_one') : tf('access_trail.write_steps', { n: String(e.writeSteps) })}</span>
							</div>
							{#if e.key !== null && e.entries.length > 0}
								<details class="pl-4">
									<summary class="text-xs text-text-subtle cursor-pointer">{t('access_trail.steps')} ({e.entries.length})</summary>
									<div class="space-y-1 pt-1">
										{#each e.entries as s (s.id)}{@render line(s)}{/each}
									</div>
								</details>
							{/if}
						{:else if e.kind === 'bulk'}
							<div class="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-sm">
								<span class="text-xs text-text-subtle tabular-nums">{when(e.at)}</span>
								<span class="text-text-muted">{kindText(e)}</span>
								<span class="font-mono text-xs break-all">{e.action}{#if e.host} · {e.host}{:else if e.store} · {t(e.store === 'files' ? 'bulk.system.workspace' : 'bulk.system.data_store')}{/if}</span>
								<span class="text-xs" data-status>{statusText(e.status)}</span>
								<span class="text-xs text-text-muted">{e.windows === 1 ? t('access_trail.windows_one') : tf('access_trail.windows', { n: String(e.windows) })}</span>
								<span class="text-xs text-text-muted" data-targets>{targetsText(e.targets)}</span>
								{#if e.planned}<span class="text-xs text-text-muted" data-note>{t('access_trail.planned')}</span>{/if}
							</div>
						{:else}
							{@render line(e)}
						{/if}
					</li>
					{/if}
				{/each}
			</ul>
		{/if}

		{#if !complete}
			<p class="text-sm text-text-muted" data-state="incomplete">{t('access_trail.incomplete')}</p>
		{/if}
		{#if olderFailed}
			<p class="text-sm text-danger" data-state="older-error">{t('access_trail.error_older')}</p>
		{/if}
		{#if before !== null}
			<button type="button" onclick={loadOlder} disabled={loadingOlder}
				class="px-3 py-1.5 text-sm border border-border rounded hover:bg-accent/5 disabled:opacity-50">{t('access_trail.load_older')}</button>
		{/if}
	{/if}
</div>
