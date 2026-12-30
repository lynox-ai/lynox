<script lang="ts">
	import { t } from '../i18n.svelte.js';
	import { thinkingHead, thinkingTail } from '../utils/thinking-line.js';
	import { formatStepTime } from '../utils/workflow-progress.js';

	interface Props {
		/** The reasoning, already masked. */
		text: string;
		/** Whether the model is still writing it. */
		live: boolean;
		/** When its first words arrived; absent on a message from before this was kept. */
		startedAt?: number | undefined;
	}

	let { text, live, startedAt }: Props = $props();

	// The seconds count on while no words come: a model that pauses still shows that it runs.
	let now = $state(Date.now());
	$effect(() => {
		if (!live) return;
		now = Date.now();
		const timer = setInterval(() => { now = Date.now(); }, 1000);
		return () => clearInterval(timer);
	});
</script>

<details class="text-xs text-text-subtle border-l-2 border-accent/20 pl-3 py-0.5 my-1" data-thinking={live ? 'live' : 'done'}>
	<summary class="cursor-pointer hover:text-text-muted">
		<span class="font-mono uppercase tracking-widest text-[10px] text-text-subtle/60">{t('chat.thinking_label')}</span>
		{#if live && startedAt !== undefined}
			<span class="text-text-subtle/50" aria-hidden="true">·</span>
			<span class="font-mono tabular-nums text-[11px]" data-thinking-time>{formatStepTime(now - startedAt)}</span>
			<span class="text-text-subtle/50" aria-hidden="true">·</span>
		{/if}
		<span class="text-text-subtle/50 ml-1.5" data-thinking-text>{live ? thinkingTail(text) : thinkingHead(text)}</span>
	</summary>
	<pre class="mt-1.5 whitespace-pre-wrap font-mono text-[11px] leading-relaxed text-text-subtle/60">{text}</pre>
</details>
