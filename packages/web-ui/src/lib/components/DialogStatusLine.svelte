<script lang="ts">
	import { tick } from 'svelte';
	import { reviewLayoutChanged } from '../utils/dialog-sticky.js';
	// The line at the head of a review dialog that says why it is open again (the steps changed, the
	// plan changed while it was looked at). Every such line is a refusal that ends in what to do, so
	// it is never cut: a cut line hid exactly that part on a phone. While it fits in three lines it
	// stays in sight as the review scrolls, so the reason and what it marks are read together. A
	// longer line scrolls with the rest, whole, or it would cover the review. Where the frame is low
	// (a phone held sideways, a page zoomed in), nothing stays: the whole frame scrolls, as without
	// this line, and everything in it stays reachable. Same query as DIALOG_FOOT_CLASS
	// (utils/dialog-sticky.ts).
	let { text, testid, el = $bindable(null) }: {
		text: string;
		testid: string;
		/** The line itself (role=status), for a caller that brings it into view. */
		el?: HTMLElement | null;
	} = $props();

	/** Lines a line may take and still stay in sight. */
	const STAYS_UP_TO_LINES = 3;

	let tall = $state(false);
	// The value last measured, outside the state, so measuring does not depend on its own result.
	let wasTall = false;
	let wrap: HTMLElement | null = $state(null);

	// Short or not is read from the rendered line: the same text fits on a wide screen and not on a
	// phone. A line whose line height cannot be read counts as short, and stays in sight.
	$effect(() => {
		const line = el;
		void text;
		if (line === null) return;
		const measure = (): void => {
			// Read only as pixels, as browsers resolve it; `normal` or a bare factor counts as unreadable.
			const raw = getComputedStyle(line).lineHeight;
			const lineHeight = raw.endsWith('px') ? Number.parseFloat(raw) : Number.NaN;
			const now = lineHeight > 0 && line.scrollHeight > lineHeight * STAYS_UP_TO_LINES + 1;
			tall = now;
			if (now === wasTall) return;
			wasTall = now;
			// Staying or not moves what is below: a changed part brought into sight is brought again
			// once the line is laid out anew (utils/dialog-sticky.ts).
			void tick().then(() => { const frame = wrap?.parentElement; if (frame) reviewLayoutChanged(frame); });
		};
		measure();
		// Once more after the next paint: a new reason is laid out in the same pass.
		const later = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(measure) : null;
		const watch = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null;
		watch?.observe(line);
		return () => {
			if (later !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(later);
			watch?.disconnect();
		};
	});
</script>

<div
	bind:this={wrap}
	data-dialog-status
	class="-mx-5 px-5 pb-3 bg-bg border-border {tall ? '' : '[@media(min-height:30rem)]:sticky [@media(min-height:30rem)]:-top-5 [@media(min-height:30rem)]:z-10 [@media(min-height:30rem)]:pt-2 [@media(min-height:30rem)]:mb-3 [@media(min-height:30rem)]:border-b'}"
>
	<div class="rounded-[var(--radius-sm)] border border-warning/30 bg-warning/10 px-3 py-2 text-xs">
		<p bind:this={el} role="status" data-testid={testid} class="break-words">{text}</p>
	</div>
</div>
