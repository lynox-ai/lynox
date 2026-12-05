<script lang="ts">
	import { getToasts, dismissToast, claimToastHost, toastHostClaimed } from '../stores/toast.svelte.js';
	import Icon from '../primitives/Icon.svelte';
	import { t } from '../i18n.svelte.js';
	import { Z_TOAST } from '../utils/layers.js';

	/** `inShell`: the container the app shell draws inside its own root (see `claimToastHost`). */
	let { inShell = false }: { inShell?: boolean } = $props();

	// A pre-effect runs before the DOM update, and the root layout's container stands down in the
	// flush that follows in the same task, before the browser paints: the two never show together.
	$effect.pre(() => {
		if (inShell) return claimToastHost();
	});

	const toasts = $derived(getToasts());
	const shown = $derived(inShell || !toastHostClaimed());
</script>

<!--
	a11y (WCAG 4.1.3 Status Messages): the OUTER container is a persistent polite
	live region — it stays in the DOM even with no toasts, so a toast injected
	later is reliably announced (a live region must already exist before its
	content changes; mounting region + text together is the classic
	unreliably-announced case). Error toasts additionally carry role="alert" for
	an assertive interrupt. The empty container must not eat clicks across the
	screen edge it sits on, so it is pointer-events-none and each toast re-enables
	pointer-events on itself.

	Placement: at every width a toast sits at the top, 3.5rem below the safe area (under the app
	shell's 3rem header; pages without that header keep the same gap), newest first. At the bottom it covered the chat input: below `sm` the whole row, from `sm`
	up its right end (stop, microphone, send), and the on-screen keyboard covers the bottom too.
	From `sm` up it keeps to the right, at most `max-w-sm` wide. Newest first comes from the DOM
	order (the list is walked from its end), not from a reversed column, so the tab order and the
	order on screen are the same.

	Layer: inside the app, a standing toast stands above every overlay (a full-screen preview, a
	dialog, the setup wizard): an error raised in one must be seen there. Of the app's own layers,
	four stand above it: the command palette and the language, model and thread-actions menus,
	each with its backdrop. What the browser draws itself (a native select's list, a confirm)
	stands above all of them anyway. Each is opened by the user and can open over the
	toast's place; while one is open, its backdrop takes the first click, the toast the next. The
	palette does not open over a modal (CommandPalette.svelte). The values: `Z_TOAST`, `Z_ABOVE_TOAST`
	(utils/layers.ts). Inside the app shell the shell draws this container as the last child of
	its root, a stacking context of its own; drawn from outside, it would stand over the four too.
-->
{#if shown}
<div
	class="fixed top-[calc(env(safe-area-inset-top,0px)+3.5rem)] right-4 left-4 sm:left-auto {Z_TOAST} flex flex-col gap-2 sm:max-w-sm pointer-events-none"
	data-testid="toast-container"
	aria-live="polite"
	aria-atomic="false"
>
	{#each [...toasts].reverse() as toast (toast.id)}
		<div
			role={toast.type === 'error' ? 'alert' : undefined}
			class="pointer-events-auto rounded-[var(--radius-md)] px-4 py-3 text-sm shadow-lg transition-all animate-in flex items-start gap-3
			bg-bg-elevated border border-border border-l-4 text-text
			{toast.type === 'success' ? 'border-l-success' :
			 toast.type === 'error' ? 'border-l-danger' :
			 'border-l-accent'}"
		>
			<!-- Type icon (monochrome, tinted by type) — a solid readable toast: the
			     colour is a small icon + a left accent, not a translucent tint. -->
			<Icon
				name={toast.type === 'success' ? 'check_circle' : toast.type === 'error' ? 'warning' : 'info'}
				size="sm"
				class={`shrink-0 mt-0.5 ${toast.type === 'success' ? 'text-success' : toast.type === 'error' ? 'text-danger' : 'text-accent'}`}
			/>
			<span class="flex-1">{toast.message}</span>
			{#if toast.action}
				{@const action = toast.action}
				<button
					type="button"
					onclick={() => { action.handler(); dismissToast(toast.id); }}
					class="shrink-0 rounded-[var(--radius-sm)] border border-border px-2 py-1 text-xs font-medium text-text hover:bg-bg-subtle transition-colors"
				>
					{action.label}
				</button>
			{/if}
			<button
				type="button"
				onclick={() => dismissToast(toast.id)}
				aria-label={t('common.dismiss')}
				class="shrink-0 -mr-1 -mt-0.5 rounded-[var(--radius-sm)] p-1 text-text-muted hover:text-text hover:bg-bg-subtle transition-colors"
			>
				<Icon name="x" size="xs" />
			</button>
		</div>
	{/each}
</div>
{/if}

<style>
	/* The toasts hang from the top, so they come in from above. */
	.animate-in {
		animation: slideDown 0.2s ease-out;
	}
	@keyframes slideDown {
		from { opacity: 0; transform: translateY(-8px); }
		to { opacity: 1; transform: translateY(0); }
	}
</style>
