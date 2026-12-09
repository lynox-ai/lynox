<!--
	Workspace Limits (PRD-IA-V2 P3-PR-B) — Final canonical home for spend-limits +
	HTTP-rate-cap after P3-PR-X deleted CostLimits.svelte. Backend SSoT is
	`/api/config` (PUT). Legacy URL `/app/hub/cost-limits` 301-redirects here.

	Settings v3 PR 3 (Items 8/9/11, 2026-05-19):
	- Effective-limits pills row always shown (Item 11 — transparency).
	- Managed tier renders the editable inputs grayed-with-tooltip instead of
	  hidden (Item 8 — show-all-grayed pattern). The "contact support" CTA
	  remains below the inputs as the actionable path.
	- Hard limits (spawn caps, HTTP-tool caps, default context window) sourced
	  from /api/config.capabilities.hard_limits (Item 9 — read-only pills).

	Tier-awareness audit:
	| Setting                | Self-host | BYOK | Managed |
	|------------------------|-----------|------|---------|
	| max_*_cost_usd         | ✓ edit    | ✓ edit | ✗ grayed + CTA |
	| max_http_requests_per_hour | ✓ edit | ✓ edit | ✗ grayed + CTA |
	| Effective-limits pills | ✓ pills   | ✓ pills | ✓ tier-label pill |
-->
<script lang="ts">
	import { cpSuppliesLLMKey } from '../utils/billing-tier.js';
	import { getApiBase } from '../config.svelte.js';
	import { saveFailedText, throwIfRefused } from '../api/save-refusal.js';
	import { t } from '../i18n.svelte.js';
	import { addToast } from '../stores/toast.svelte.js';
	import { formatContextWindow } from '../utils/context-window.js';
	import { isMandateSession, viewerNote } from '../stores/settings-viewer.svelte.js';
	import OwnerOnlyNotice from './settings-readonly/OwnerOnlyNotice.svelte';
	import ReadOnlyRows from './settings-readonly/ReadOnlyRows.svelte';
	import { orNotSet } from './settings-readonly/values.js';
	import { parseCostCaps, parseCostCapDefaults, defaultLine, ceilingLine, capFieldError, capUSD, fillCapText, staleOwnValue, staleLine, type CostCaps, type CostCapDefaults, type CostCapName, type CapText } from '../utils/cost-caps.js';

	interface UserConfig {
		max_monthly_cost_usd?: number;
		max_daily_cost_usd?: number;
		max_session_cost_usd?: number;
		max_http_requests_per_hour?: number;
	}

	// Subset of /api/config.capabilities.hard_limits surfaced to the UI.
	// Self-host/BYOK → numeric. Managed → tier-tag + contact_for_quotas only.
	interface HardLimitsNumeric {
		per_spawn_cents: number;
		max_per_spawn_cents: number;
		spawn_max_turns: number;
		spawn_max_agents_per_call: number;
		spawn_max_depth: number;
		tool_http_per_hour: number;
		tool_http_per_day: number;
		default_context_window_tokens: number;
	}
	interface HardLimitsManaged {
		tier: 'managed';
		contact_for_quotas: true;
	}
	type HardLimits = HardLimitsNumeric | HardLimitsManaged;

	function isManagedLimits(h: HardLimits | null): h is HardLimitsManaged {
		return h !== null && 'tier' in h && h.tier === 'managed';
	}

	let config = $state<UserConfig>({});
	let hardLimits = $state<HardLimits | null>(null);
	let managed = $state(false);
	/** The ceilings the environment sets per spending cap; an own value holds only below them. */
	let costCaps = $state<CostCaps>({});
	/** Without a ceiling: the fixed value that holds when no own value is set. */
	let capDefaults = $state<CostCapDefaults>({});
	/** Stored own values above their ceiling: they do not apply; shown empty, with a line. */
	let staleOwn = $state<Partial<Record<CostCapName, number>>>({});
	let loaded = $state(false);
	let saving = $state(false);

	async function load(): Promise<void> {
		try {
			const noteViewer = viewerNote();
			const res = await fetch(`${getApiBase()}/config`);
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			const body = (await res.json()) as UserConfig & {
				managed?: string;
				capabilities?: { hard_limits?: HardLimits };
				cost_caps?: unknown;
			};
			noteViewer(body);
			// Narrow to the 4 fields this surface owns — preserves type safety
			// and avoids stomping unrelated config on save.
			config = {
				max_monthly_cost_usd: body.max_monthly_cost_usd,
				max_daily_cost_usd: body.max_daily_cost_usd,
				max_session_cost_usd: body.max_session_cost_usd,
				max_http_requests_per_hour: body.max_http_requests_per_hour,
			};
			managed = cpSuppliesLLMKey(body.managed);
			costCaps = parseCostCaps(body.cost_caps);
			capDefaults = parseCostCapDefaults(body.cost_caps);
			const stale: Partial<Record<CostCapName, number>> = {};
			for (const name of ['session', 'daily', 'monthly'] as const) {
				const own = staleOwnValue(config[CAP_FIELD[name]], costCaps[name]);
				if (own !== null) { stale[name] = own; config[CAP_FIELD[name]] = undefined; }
			}
			staleOwn = stale;
			hardLimits = body.capabilities?.hard_limits ?? null;
			loaded = true;
		} catch (e) {
			addToast(e instanceof Error ? e.message : t('cost_limits.load_failed'), 'error', 5000);
		}
	}

	const CAP_FIELD = {
		session: 'max_session_cost_usd',
		daily: 'max_daily_cost_usd',
		monthly: 'max_monthly_cost_usd',
	} as const satisfies Record<CostCapName, keyof UserConfig>;

	/** Why each spending field cannot be saved as typed, or nothing. */
	const fieldErrors = $derived({
		session: capFieldError(config.max_session_cost_usd, costCaps.session),
		daily: capFieldError(config.max_daily_cost_usd, costCaps.daily),
		monthly: capFieldError(config.max_monthly_cost_usd, costCaps.monthly),
	} satisfies Record<CostCapName, CapText | null>);

	/** A spending field as it is sent: a number, or null when empty, which clears an own value. */
	function capOut(name: CostCapName): number | null {
		const v = config[CAP_FIELD[name]];
		return typeof v === 'number' && Number.isFinite(v) ? v : null;
	}

	function placeholderFor(name: CostCapName, fallback: string): string {
		const view = costCaps[name];
		if (view !== undefined) return capUSD(view.ceilingUSD);
		const d = capDefaults[name];
		return d === undefined ? fallback : capUSD(d);
	}

	async function save(): Promise<void> {
		if (!loaded) return;
		if (fieldErrors.session !== null || fieldErrors.daily !== null || fieldErrors.monthly !== null) return;
		// Drop the HTTP rate-cap entirely when blank/zero so the engine falls back
		// to its built-in default (200/hr) rather than persisting a 0-cap that
		// would brick every HTTP-tool call.
		const raw = config.max_http_requests_per_hour;
		const httpCap: { max_http_requests_per_hour?: number } = {};
		if (typeof raw === 'number' && raw > 0 && Number.isFinite(raw)) {
			httpCap.max_http_requests_per_hour = Math.floor(raw);
		}
		saving = true;
		try {
			const res = await fetch(`${getApiBase()}/config`, {
				method: 'PUT',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					max_monthly_cost_usd: capOut('monthly'),
					max_daily_cost_usd: capOut('daily'),
					max_session_cost_usd: capOut('session'),
					...httpCap,
				}),
			});
			await throwIfRefused(res);
			// Every stale value was sent as null or replaced by a typed one: none is stored any more.
			staleOwn = {};
			addToast(t('cost_limits.saved'), 'success', 3000);
		} catch (e) {
			addToast(saveFailedText(e, t('cost_limits.save_failed')), 'error', 5000);
		} finally {
			saving = false;
		}
	}

	$effect(() => { void load(); });
</script>

{#snippet capText(text: CapText, tone: string)}
	{@const parts = fillCapText(t(text.key), text)}
	<p class="mt-1 text-xs {tone}">{parts.before}{#if parts.variable !== null}<code class="font-mono">{parts.variable}</code>{/if}{parts.after}</p>
{/snippet}

<div class="space-y-6 max-w-3xl mx-auto p-4">
	<a href="/app/settings" class="text-xs text-text-subtle hover:text-text transition-colors">&larr; {t('account.back_to_settings')}</a>
	<header>
		<h1 class="text-2xl font-semibold mb-1">{t('settings.workspace.limits')}</h1>
		<p class="text-sm text-text-muted">{t('settings.workspace.limits_desc')}</p>
	</header>

	{#if !loaded}
		<p class="text-sm text-text-muted">{t('cost_limits.loading')}</p>
	{:else}
		{#if isMandateSession()}
			<!-- A mandate's session: the values as text (ux U-104); PUT /api/config is the owner's. -->
			<OwnerOnlyNotice />
		{/if}
		<!-- Item 9/11: Effective-limits pills row. Self-host/BYOK pills carry
		     numeric caps from getHardLimits(); managed renders a tier-tag pill
		     since the CP enforces per-customer caps not exposed here. Section
		     suppressed entirely when hard_limits is missing (older engine) so
		     we don't render a heading over an empty row. -->
		{#if hardLimits}
			<section aria-labelledby="wl-pills-heading" class="space-y-2">
				<h2 id="wl-pills-heading" class="text-sm font-medium text-text-muted">
					{t('settings.workspace.limits.effective_heading')}
				</h2>
				<div class="flex flex-wrap gap-2 text-xs">
					{#if !isManagedLimits(hardLimits)}
						<span class="rounded border border-border bg-bg-subtle px-2 py-1">
							<span class="text-text-muted">{t('settings.workspace.limits.pill_spawn_budget')}:</span>
							<span class="font-mono">${(hardLimits.per_spawn_cents / 100).toFixed(2)} – ${(hardLimits.max_per_spawn_cents / 100).toFixed(2)}</span>
						</span>
						<span class="rounded border border-border bg-bg-subtle px-2 py-1">
							<span class="text-text-muted">{t('settings.workspace.limits.pill_spawn_turns')}:</span>
							<span class="font-mono">{hardLimits.spawn_max_turns}</span>
						</span>
						<span class="rounded border border-border bg-bg-subtle px-2 py-1">
							<span class="text-text-muted">{t('settings.workspace.limits.pill_spawn_depth')}:</span>
							<span class="font-mono">{hardLimits.spawn_max_depth}</span>
						</span>
						<span class="rounded border border-border bg-bg-subtle px-2 py-1">
							<span class="text-text-muted">{t('settings.workspace.limits.pill_http_hour')}:</span>
							<span class="font-mono">{hardLimits.tool_http_per_hour}/h</span>
						</span>
						<span class="rounded border border-border bg-bg-subtle px-2 py-1">
							<span class="text-text-muted">{t('settings.workspace.limits.pill_http_day')}:</span>
							<span class="font-mono">{hardLimits.tool_http_per_day}/d</span>
						</span>
						<span class="rounded border border-border bg-bg-subtle px-2 py-1">
							<span class="text-text-muted">{t('settings.workspace.limits.pill_ctx_default')}:</span>
							<span class="font-mono">{formatContextWindow(hardLimits.default_context_window_tokens)}</span>
						</span>
					{:else}
						<span class="rounded border border-accent/40 bg-accent/5 px-2 py-1">
							<span class="text-text-muted">{t('settings.workspace.limits.pill_tier')}:</span>
							<span class="font-mono">{hardLimits.tier}</span>
						</span>
						<span class="text-text-muted self-center">{t('settings.workspace.limits.pill_managed_note')}</span>
					{/if}
				</div>
			</section>
		{/if}

		{#if isMandateSession()}
			<ReadOnlyRows rows={[
				{ label: t('config.monthly_limit'), value: orNotSet(config.max_monthly_cost_usd) },
				{ label: t('config.daily_limit'), value: orNotSet(config.max_daily_cost_usd) },
				{ label: t('config.session_limit'), value: orNotSet(config.max_session_cost_usd) },
				{ label: t('config.http_rate_limit'), value: orNotSet(config.max_http_requests_per_hour) },
			]} />
		{:else}
		<!-- Spend limits — Item 8: grayed on managed (with tooltip) instead of
		     hidden. Inputs always rendered so the user can see what's gated. -->
		<section aria-labelledby="wl-spend-heading" class="border-t border-border pt-6">
			<h2 id="wl-spend-heading" class="text-lg font-medium mb-1">{t('settings.workspace.limits.spend_heading')}</h2>
			{#if !managed}
				<!-- On a managed plan nothing stands under the fields: the plan sets them (note above). -->
				<p class="text-xs text-text-muted mb-3">{t('settings.workspace.limits.spend_subtitle')}</p>
			{/if}
			<div class="grid gap-4 sm:grid-cols-3">
				<div>
				<label class="block" title={managed ? t('settings.workspace.limits.disabled_managed_tooltip') : undefined}>
					<span class="block text-sm mb-1">{t('config.monthly_limit')}</span>
					<input type="number" step="1" min="0" placeholder={placeholderFor('monthly', '—')} disabled={!loaded || managed}
						aria-invalid={fieldErrors.monthly !== null}
						aria-describedby="wl-cap-monthly-note"
						class:border-danger={fieldErrors.monthly !== null}
						class="w-full font-mono px-2 py-1 border border-border rounded bg-bg disabled:opacity-50 disabled:cursor-not-allowed"
						bind:value={config.max_monthly_cost_usd} />
				</label>
				<div id="wl-cap-monthly-note">
					{#if fieldErrors.monthly}
						{@render capText(fieldErrors.monthly, 'text-danger')}
					{:else if costCaps.monthly && !managed && staleOwn.monthly !== undefined && (config.max_monthly_cost_usd === undefined || config.max_monthly_cost_usd === null)}
						{@render capText(staleLine(staleOwn.monthly, costCaps.monthly), 'text-text-muted')}
					{:else if costCaps.monthly && !managed}
						{@render capText(ceilingLine(costCaps.monthly), 'text-text-muted')}
					{:else if capDefaults.monthly !== undefined && !managed}
						{@render capText(defaultLine(capDefaults.monthly), 'text-text-muted')}
					{/if}
				</div>
				</div>
				<div>
				<label class="block" title={managed ? t('settings.workspace.limits.disabled_managed_tooltip') : undefined}>
					<span class="block text-sm mb-1">{t('config.daily_limit')}</span>
					<input type="number" step="0.5" min="0" placeholder={placeholderFor('daily', '—')} disabled={!loaded || managed}
						aria-invalid={fieldErrors.daily !== null}
						aria-describedby="wl-cap-daily-note"
						class:border-danger={fieldErrors.daily !== null}
						class="w-full font-mono px-2 py-1 border border-border rounded bg-bg disabled:opacity-50 disabled:cursor-not-allowed"
						bind:value={config.max_daily_cost_usd} />
				</label>
				<div id="wl-cap-daily-note">
					{#if fieldErrors.daily}
						{@render capText(fieldErrors.daily, 'text-danger')}
					{:else if costCaps.daily && !managed && staleOwn.daily !== undefined && (config.max_daily_cost_usd === undefined || config.max_daily_cost_usd === null)}
						{@render capText(staleLine(staleOwn.daily, costCaps.daily), 'text-text-muted')}
					{:else if costCaps.daily && !managed}
						{@render capText(ceilingLine(costCaps.daily), 'text-text-muted')}
					{:else if capDefaults.daily !== undefined && !managed}
						{@render capText(defaultLine(capDefaults.daily), 'text-text-muted')}
					{/if}
				</div>
				</div>
				<div>
				<label class="block" title={managed ? t('settings.workspace.limits.disabled_managed_tooltip') : undefined}>
					<span class="block text-sm mb-1">{t('config.session_limit')}</span>
					<input type="number" step="0.5" min="0" placeholder={placeholderFor('session', '—')} disabled={!loaded || managed}
						aria-invalid={fieldErrors.session !== null}
						aria-describedby="wl-cap-session-note"
						class:border-danger={fieldErrors.session !== null}
						class="w-full font-mono px-2 py-1 border border-border rounded bg-bg disabled:opacity-50 disabled:cursor-not-allowed"
						bind:value={config.max_session_cost_usd} />
				</label>
				<div id="wl-cap-session-note">
					{#if fieldErrors.session}
						{@render capText(fieldErrors.session, 'text-danger')}
					{:else if costCaps.session && !managed && staleOwn.session !== undefined && (config.max_session_cost_usd === undefined || config.max_session_cost_usd === null)}
						{@render capText(staleLine(staleOwn.session, costCaps.session), 'text-text-muted')}
					{:else if costCaps.session && !managed}
						{@render capText(ceilingLine(costCaps.session), 'text-text-muted')}
					{:else if capDefaults.session !== undefined && !managed}
						{@render capText(defaultLine(capDefaults.session), 'text-text-muted')}
					{/if}
				</div>
				</div>
			</div>
		</section>

		<!-- HTTP rate cap — Item 8: same grayed pattern. -->
		<section aria-labelledby="wl-http-heading" class="border-t border-border pt-6">
			<h2 id="wl-http-heading" class="text-lg font-medium mb-1">{t('system.http_rate_heading')}</h2>
			<p class="text-xs text-text-muted mb-3">{t('config.http_rate_limit_desc')}</p>
			<label class="block max-w-xs" title={managed ? t('settings.workspace.limits.disabled_managed_tooltip') : undefined}>
				<span class="block text-sm mb-1">{t('config.http_rate_limit')}</span>
				<input type="number" min="1" max="100000" step="1" placeholder="200"
					bind:value={config.max_http_requests_per_hour}
					disabled={!loaded || managed}
					class="w-full font-mono px-2 py-1 border border-border rounded bg-bg disabled:opacity-50 disabled:cursor-not-allowed" />
			</label>
		</section>

		{#if managed}
			<!-- Item 8: managed tier needs an actionable path even though inputs
			     are disabled. Replaces the pre-PR3 "managed notice hides everything"
			     pattern with "show grayed + actionable CTA below". -->
			<section class="border-t border-border pt-6 text-sm text-text-muted">
				<p>{t('cost_limits.hard.managed_notice')}
					<a href="mailto:support@lynox.ai" class="text-accent-text underline">support@lynox.ai</a>
				</p>
			</section>
		{:else}
			<!-- Save row — self-host/BYOK only. -->
			<div class="flex justify-end pt-2">
				<button type="button" onclick={save} disabled={saving || !loaded || fieldErrors.session !== null || fieldErrors.daily !== null || fieldErrors.monthly !== null}
					class="px-4 py-2 bg-accent text-accent-fg rounded hover:opacity-90 disabled:opacity-50">
					{saving ? t('cost_limits.saving') : t('cost_limits.save')}
				</button>
			</div>
		{/if}
		{/if}
	{/if}
</div>
