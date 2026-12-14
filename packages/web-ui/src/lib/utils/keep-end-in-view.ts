/**
 * A panel that opens below a scrolling list takes its height from the list: the list's end slides
 * under the panel unless the list is scrolled down by the same amount. Whenever `panel` appears or
 * changes height, `list` is scrolled to its end — but only while `following()` says the reader was
 * at the end, so a reader who scrolled up is never pulled down.
 *
 * Returns the disconnect function, or a no-op where ResizeObserver does not exist.
 */
export function keepEndInView(list: HTMLElement, panel: HTMLElement, following: () => boolean): () => void {
	if (typeof ResizeObserver === 'undefined') return () => {};
	const ro = new ResizeObserver(() => {
		if (!following()) return;
		list.scrollTop = list.scrollHeight;
	});
	ro.observe(panel);
	return () => ro.disconnect();
}
