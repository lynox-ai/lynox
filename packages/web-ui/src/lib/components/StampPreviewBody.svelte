<script lang="ts">
	import { t } from '../i18n.svelte.js';
	import Icon from '../primitives/Icon.svelte';
	import MarkedLine from './MarkedLine.svelte';
	import { fillTemplate } from '../i18n-fill.js';
	import { personName, shownWhole } from '../utils/plan-takeover.js';
	import { CONTRACT_OFF_KEY, contractOffState, modeKey, onFailureKey, templateText, timeoutText, visible, type StampChanges, type StampPreview } from '../utils/workflow-stamp.js';
	import { allowedLines } from '../utils/stamp-contract.js';
	import { effortName, thinkingName, tierName } from '../utils/tier-words.js';
	import { MARKED_PART_FOCUS, markedPart } from '../utils/dialog-sticky.js';

	// What a workflow's stamp binds, as the owner is shown it before confirming: its mode, failure
	// strategy, limits, parameters with their defaults and contract, and every step as it runs. The
	// stamp and the takeover show the same part, so what one shows the other shows too.
	// `stepNote`: a line at a step, by its position (the takeover marks a step on someone's connection).
	// `changes`: after a refusal because what was shown moved, what differs from the version shown
	// before; each changed part carries a mark, so the owner does not have to search for it.
	// `asksNone`: after a refusal because who answers moved (asks_changed): with no one besides the
	// owner left, the box says so, since the line the refusal points to would otherwise be missing.
	let { preview: p, stepNote, changes = null, asksNone = false }: {
		preview: StampPreview;
		stepNote?: ((index: number) => string | null) | undefined;
		changes?: StampChanges | null | undefined;
		asksNone?: boolean | undefined;
	} = $props();

	// Names and lists wrap where they have a space or a separator, and inside a word only where one
	// word alone is wider than the line (a phone). Recorded calls, limits and the contract keep
	// breaking anywhere: they are read character by character.
	const WRAP = '[overflow-wrap:anywhere]';
	// Ids that name each marked part by its mark and its title (markedPart).
	const uid = $props.id();
	// An engine that sends no switch state reads as all on: nothing is said to be off.
	const contractOff = $derived(contractOffState({ requests: (p.contract?.length ?? 0) > 0, targets: p.targets !== null }, { requests: p.contractOn?.requests !== false, targets: p.contractOn?.targets !== false }));
</script>

<!-- A tier by its name, as the settings show it; a model the step names by its id, set apart, as it is. -->
{#snippet modelValue(m: string)}
	{@const name = tierName(m)}
	{#if name !== null}<span data-model-tier={m}>{name}</span>{:else}<span class="font-mono {WRAP}">{visible(m)}</span>{/if}
{/snippet}

{#snippet changedMark(id: string)}
	<span {id} data-mark-badge data-testid="stamp-changed-mark" class="inline-flex items-center gap-1 rounded-[var(--radius-sm)] border border-warning/40 bg-warning/10 px-1.5 text-warning font-medium"><Icon name="warning" size="xs" />{t('workflow_library.stamp.changed_mark')}</span>
{/snippet}

<div
	data-testid="stamp-settings"
	{...(changes?.settings ? markedPart(`${uid}-settings`) : { tabindex: -1 })}
	class={changes?.settings ? `rounded-[var(--radius-sm)] border-2 border-warning/60 px-3 py-2 mb-3 ${MARKED_PART_FOCUS}` : 'mb-3'}
>
	<!-- Its settings have no title: the mark alone names it. -->
	{#if changes?.settings}<p class="mb-1 text-xs">{@render changedMark(`${uid}-settings`)}</p>{/if}
	<dl class="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
		{#if p.mode}
			{@const key = modeKey(p.mode)}
			<dt class="text-text-subtle">{t('workflow_library.stamp.mode')}</dt><dd data-testid="stamp-mode" class={key === null ? `font-mono ${WRAP}` : WRAP}>{key === null ? visible(p.mode) : t(key)}</dd>
		{/if}
		{#if p.runs}
			<!-- Where it may run, from the rule a schedule asks: what the mode means for the owner. -->
			<dt class="text-text-subtle">{t('workflow_library.stamp.runs')}</dt><dd data-testid="stamp-runs" data-runs={p.runs} class={WRAP}>{t(`workflow_library.stamp.runs_${p.runs}`)}</dd>
		{/if}
		{#if p.asks}
			<!-- Who may answer its questions on a schedule besides the owner: a name only when it is one person; with more, each plan's stamp says who. -->
			<dt class="sr-only">{t('workflow_library.stamp.asks')}</dt><dd data-testid="stamp-asks" data-asks-count={p.asks.count} class="col-span-2 {WRAP}"><MarkedLine text={p.asks.name !== null ? fillTemplate(t('workflow_library.stamp.asks_one'), { name: shownWhole(personName(p.asks.name)) }) : fillTemplate(t('workflow_library.stamp.asks_many'), { n: String(p.asks.count) })} /></dd>
		{:else if asksNone}
			<dt class="sr-only">{t('workflow_library.stamp.asks')}</dt><dd data-testid="stamp-asks-none" class="col-span-2 {WRAP}">{t('workflow_library.stamp.asks_none')}</dd>
		{/if}
		{#if p.hosts.length > 0}
			<!-- The sites its runs read from without asking once stamped, one per line, by the name a read is
			     compared by; beside it the same name in Unicode letters when that reads differently, so a
			     name that only looks like another is seen as what it is. Under them, when it was written
			     after outside content had been read, a line that says so. -->
			<dt class="sr-only">{t('workflow_library.stamp.hosts_title')}</dt>
			<dd data-testid="stamp-hosts" class="col-span-2 {WRAP}">
				<span>{t('workflow_library.stamp.hosts')}</span>
				<ul class="mt-0.5 list-disc pl-4 space-y-0.5">{#each p.hosts as h (h.host)}<li data-testid="stamp-host"><bdi class="font-mono">{visible(h.host)}</bdi>{#if h.unicode !== null}<span class="text-text-subtle">{` · ${t('workflow_library.stamp.host_unicode')} `}</span><bdi class="font-mono" data-testid="stamp-host-unicode">{visible(h.unicode)}</bdi>{/if}</li>{/each}</ul>
				{#if p.hosts.some((h) => h.afterTaint)}<p class="mt-0.5 text-warning" data-testid="stamp-hosts-after-taint">{t('workflow_library.stamp.hosts_after_taint')}</p>{/if}
			</dd>
		{/if}
		{#if p.onFailure}
			{@const key = onFailureKey(p.onFailure)}
			<dt class="text-text-subtle">{t('workflow_library.stamp.on_failure')}</dt><dd data-testid="stamp-on-failure" class={key === null ? `font-mono ${WRAP}` : WRAP}>{key === null ? visible(p.onFailure) : t(key)}</dd>
			{#if p.onFailure === 'stop'}
				<!-- What a reader would not expect: the steps already running when one fails still finish, and cost. -->
				<dd data-testid="stamp-on-failure-note" class="col-start-2 text-text-subtle">{t('workflow_library.stamp.on_failure_stop_note')}</dd>
			{/if}
		{/if}
		{#if p.limits !== null}<dt class="text-text-subtle">{t('workflow_library.stamp.limits')}</dt><dd class="font-mono whitespace-pre-wrap break-all">{templateText(p.limits)}</dd>{/if}
	</dl>

	{#if p.parameters.length > 0}
		<p class="text-[10px] uppercase tracking-widest text-text-subtle mt-3 mb-1">{t('workflow_library.params_title')}</p>
		<ul class="space-y-0.5 text-xs font-mono">
			{#each p.parameters as param, i (i)}
				<li class={WRAP}><bdi>{visible(param.name)}</bdi>{param.required ? ' *' : ''}{param.default !== null ? ` = ${templateText(param.default)}` : ''}
					<!-- What the contract allows for it, as the run enforces it at bind (U-451): one line per
					     rule, in words, each value in a box. -->
					{#each allowedLines(param.allowed) as line, j (j)}
						<span data-testid="stamp-param-allowed" class="block pl-4 font-sans text-text-subtle"><MarkedLine text={line} /></span>
					{/each}
				</li>
			{/each}
		</ul>
	{/if}

	{#if p.contract !== null && p.contract.length === 0 && p.targets === null}
		<!-- A contract that grants nothing says so, so the missing list does not read as unknown (U-451).
		     One that names only fixed targets still writes without asking, so it never says this. -->
		<p data-testid="stamp-contract-none" class="mt-3 text-xs text-text-subtle">{t('workflow_library.contract_none')}</p>
	{:else if p.contract !== null || p.targets !== null}
		<div class="rounded-[var(--radius-sm)] border border-warning/30 bg-warning/10 p-3 mt-3 text-xs">
			<p class="font-medium mb-1 flex items-center gap-1"><Icon name="warning" size="xs" />{t(contractOff.allOff ? 'workflow_library.schedule_contract_saved_title' : 'workflow_library.schedule_contract_title')}</p>
			<ul class="space-y-0.5 text-text-subtle font-mono">
				<!-- Keyed by position: a cross product can list the same tuple twice. -->
				{#each p.contract ?? [] as line, i (i)}
					<li class="break-all">{visible(line)}</li>
				{/each}
				{#each p.targets?.documents ?? [] as id, i (i)}
					<li data-testid="stamp-contract-target" class="break-all">{t('workflow_library.grant_target_document')}: {visible(id)}
						<!-- A grant from before sheets were bound: a run asks before it writes here. -->
						{#if p.targets?.withoutSheet.includes(id)}
							<span data-testid="stamp-contract-target-no-sheet" class="block font-sans break-normal">{t('workflow_library.grant_target_no_sheet')}</span>
						{/if}
					</li>
				{/each}
				{#each p.targets?.calendars ?? [] as id, i (i)}
					<li data-testid="stamp-contract-target" class="break-all">{t('workflow_library.grant_target_calendar')}: {visible(id)}</li>
				{/each}
			</ul>
			<!-- A part whose switch is off on this instance lifts nothing in a run. -->
			{#if contractOff.off !== null}
				<p data-testid="stamp-contract-off" class="mt-1 text-text-subtle">{t(CONTRACT_OFF_KEY[contractOff.off])}</p>
			{/if}
		</div>
	{/if}
</div>

<div class="space-y-2">
	{#if p.steps.length === 0}
		<p data-testid="stamp-no-steps" class="text-xs text-text-subtle">{t('workflow_library.stamp.no_steps')}</p>
	{/if}
	{#if changes && changes.removed.length > 0}
		<p data-testid="stamp-removed" {...markedPart(`${uid}-removed-mark ${uid}-removed`)} class="rounded-[var(--radius-sm)] border-2 border-warning/60 px-3 py-2 text-xs {MARKED_PART_FOCUS} {WRAP}">{@render changedMark(`${uid}-removed-mark`)} <span id="{uid}-removed">{t('workflow_library.stamp.removed_steps')}</span> <span class="font-mono">{visible(changes.removed.join(', '))}</span></p>
	{/if}
	{#each p.steps as step, i (i)}
		{@const changed = changes?.steps.has(i) === true}
		<div
			data-testid="stamp-step"
			{...(changed ? markedPart(`${uid}-step-${i}-word ${uid}-step-${i}-id ${uid}-step-${i}-mark`) : { tabindex: -1 })}
			class="rounded-[var(--radius-sm)] bg-bg-subtle px-3 py-2 text-xs {changed ? `border-2 border-warning/60 ${MARKED_PART_FOCUS}` : 'outline-none border border-border'}"
		>
			<!-- A step has no name, so its id heads it, after a word that says what it is. No number:
			     the engine starts steps by what they depend on, not by their place in this list, and a
			     number would claim an order. The task follows once, whole. -->
			<p data-testid="stamp-step-head" class="flex flex-wrap items-baseline gap-x-2 gap-y-1"><span id="{uid}-step-{i}-word" class="font-medium">{t('workflow_library.stamp.step')}</span> <span id="{uid}-step-{i}-id" class="font-mono text-text-subtle {WRAP}">{visible(step.id)}</span>{#if changed}{@render changedMark(`${uid}-step-${i}-mark`)}{/if}</p>
			{#if stepNote}
				{@const note = stepNote(i)}
				{#if note !== null}
					<p data-testid="stamp-step-note" class="mt-1 inline-flex items-center gap-1 rounded-[var(--radius-sm)] border border-warning/30 bg-warning/10 px-1.5 text-warning break-words"><Icon name="warning" size="xs" /><span><MarkedLine text={note} /></span></p>
				{/if}
			{/if}
			<!-- Everything that decides what the step does is printed, never folded away: a
			     harmless task text can sit beside a recorded call to another host. -->
			{#if step.tool}
				<p class="text-[10px] uppercase tracking-widest text-text-subtle mt-2 mb-0.5">{t('workflow_library.stamp.call')}</p>
				<p class="font-mono {WRAP}">{visible(step.tool)}</p>
				{#if templateText(step.inputTemplate) !== ''}
					<pre class="mt-1 overflow-hidden whitespace-pre-wrap break-all rounded border border-border bg-bg px-2 py-1 font-mono">{templateText(step.inputTemplate)}</pre>
				{/if}
			{/if}
			<p class="text-[10px] uppercase tracking-widest text-text-subtle mt-2 mb-0.5">{t('workflow.task')}</p>
			<p data-testid="stamp-step-task" class="whitespace-pre-wrap break-words">{visible(step.task)}</p>
			{#if step.role}
				<!-- First: a role can change the tools and the model below at run time. -->
				{#if step.roleGrant}
					{@const g = step.roleGrant}
					<!-- What the role sets, under one heading: no line claims to be what the run takes. -->
					<p class="mt-2" data-testid="stamp-role"><span class="text-text-subtle">{t('workflow_library.stamp.role_heading')}</span> <span class="font-mono {WRAP}">{visible(step.role)}</span>{#if g.readOnly} <span class="ml-1 rounded-[var(--radius-sm)] border border-border px-1 text-text-subtle">{t('workflow_library.stamp.role_read_only')}</span>{/if}</p>
					<div data-testid="stamp-role-grant" class="ml-3">
						<!-- The step's own value wins at run time; the role's applies only where the step sets none. -->
						{#if g.model && !step.model}<p class="mt-1"><span class="text-text-subtle">{t('workflow_library.stamp.model')}:</span> {@render modelValue(g.model)}</p>{/if}
						{#if g.effort && !step.effort}<p class="mt-1"><span class="text-text-subtle">{t('workflow_library.stamp.effort')}:</span> <span>{effortName(g.effort)}</span></p>{/if}
						{#if g.allowTools !== null}<p class="mt-1"><span class="text-text-subtle">{t('workflow_library.stamp.role_allows')}:</span> {#if g.allowTools.length === 0}<span>{t('workflow_library.stamp.no_tools')}</span>{:else}<span data-testid="stamp-tool-list" class="font-mono {WRAP}">{visible(g.allowTools.join(', '))}</span>{/if}</p>{/if}
						{#if g.denyTools !== null}<p class="mt-1"><span class="text-text-subtle">{t('workflow_library.stamp.role_blocks')}:</span> {#if g.denyTools.length === 0}<span>{t('workflow_library.stamp.no_tools')}</span>{:else}<span data-testid="stamp-tool-list" class="font-mono {WRAP}">{visible(g.denyTools.join(', '))}</span>{/if}</p>{/if}
						{#if g.readOnly && g.allowTools !== null && g.allowTools.length > 0}<p class="mt-1 text-text-subtle" data-testid="stamp-role-read-only-allows">{t('workflow_library.stamp.role_read_only_allows')}</p>{/if}
					</div>
					<p class="mt-1 text-text-subtle" data-testid="stamp-role-hint">{t('workflow_library.stamp.role_hint')}</p>
				{:else}
					<p class="mt-2" data-testid="stamp-role"><span class="text-text-subtle">{t('workflow_library.stamp.role')}:</span> <span class="font-mono {WRAP}">{visible(step.role)}</span></p>
					<!-- A role the engine does not know: the step stops at run time, so no hint on how its tools are worked out. -->
					<p class="mt-1 text-warning" data-testid="stamp-role-unknown">{t('workflow_library.stamp.role_unknown')}</p>
				{/if}
			{/if}
			{#if step.tools.length > 0}
				<p class="mt-2"><span class="text-text-subtle">{t('workflow_library.stamp.tools')}:</span> <span data-testid="stamp-tool-list" class="font-mono {WRAP}">{visible(step.tools.join(', '))}</span></p>
			{/if}
			{#if step.model}
				<p class="mt-1"><span class="text-text-subtle">{t('workflow_library.stamp.model')}:</span> {@render modelValue(step.model)}</p>
			{:else if !step.roleGrant?.model && !(step.role && !step.roleGrant)}
				<!-- Neither the step nor its role names a model: the engine runs it on fast. An unknown role stops the step, so no model is claimed. -->
				<p class="mt-1" data-testid="stamp-model-default"><span class="text-text-subtle">{t('workflow_library.stamp.model')}:</span> <span>{t('workflow_library.stamp.model_default')}</span></p>
			{/if}
			{#if step.effort}
				<p class="mt-1"><span class="text-text-subtle">{t('workflow_library.stamp.effort')}:</span> <span>{effortName(step.effort)}</span></p>
			{/if}
			{#if step.thinking}
				<p class="mt-1"><span class="text-text-subtle">{t('workflow_library.stamp.thinking')}:</span> <span>{thinkingName(step.thinking)}</span></p>
			{/if}
			<!-- No limit set means the engine's default, which is a limit all the same. -->
			<p class="mt-1"><span class="text-text-subtle">{t('workflow_library.stamp.timeout')}:</span> <span class="font-mono">{step.timeoutMs === null ? t('workflow_library.stamp.timeout_default') : step.timeoutMs === 0 ? t('workflow_library.stamp.timeout_zero') : timeoutText(step.timeoutMs)}</span></p>
			{#if step.inputFrom.length > 0}
				<p class="mt-1"><span class="text-text-subtle">{t('workflow.depends_on')}:</span> <span class="font-mono {WRAP}">{visible(step.inputFrom.join(', '))}</span></p>
			{/if}
		</div>
	{/each}
</div>
