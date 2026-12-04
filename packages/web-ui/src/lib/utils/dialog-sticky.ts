// The foot of a review dialog (stamp, takeover): its buttons stay in sight at the bottom of the
// scrolling frame, on an opaque ground with a line above, so the review never scrolls them away.
// Only where the frame is high enough; lower (a phone held sideways, a page zoomed in), the
// whole frame scrolls and the buttons come last, as before. Their labels are fixed words, so the
// foot cannot grow past the frame. Same query as DialogStatusLine.svelte.
export const DIALOG_FOOT_CLASS =
	'flex items-center justify-end gap-2 mt-5 -mx-5 -mb-5 px-5 pt-3 pb-5 bg-bg border-border ' +
	'[@media(min-height:30rem)]:sticky [@media(min-height:30rem)]:-bottom-5 [@media(min-height:30rem)]:z-10 [@media(min-height:30rem)]:border-t';

// The height a part takes over the review while it stays in sight; 0 while it scrolls with it.
function heldHeight(part: HTMLElement | null): number {
	if (part === null || typeof getComputedStyle !== 'function') return 0;
	return getComputedStyle(part).position === 'sticky' ? part.getBoundingClientRect().height : 0;
}

/**
 * Keeps what scrolls into view in the frame clear of the parts that stay in sight: the frame's
 * scroll padding is their height, read from the frame as rendered now. Browsers apply it when
 * focus moves (Tab) and to `scrollIntoView`.
 */
export function syncScrollPadding(frame: HTMLElement): void {
	const top = heldHeight(frame.querySelector<HTMLElement>(':scope > [data-dialog-status]'));
	const foot = heldHeight(frame.querySelector<HTMLElement>(':scope > [data-dialog-foot]'));
	frame.style.scrollPaddingTop = top > 0 ? `${top + 8}px` : '';
	frame.style.scrollPaddingBottom = foot > 0 ? `${foot + 8}px` : '';
}

/**
 * Holds the frame's scroll padding while the dialog is open: again when the frame or one of its
 * parts changes size (the window, a status line that starts or stops staying in sight), and when
 * the status line comes or goes.
 * Returns the cleanup.
 */
export function holdScrollPadding(frame: HTMLElement): () => void {
	const sync = (): void => syncScrollPadding(frame);
	const sizes = typeof ResizeObserver === 'function' ? new ResizeObserver(sync) : null;
	const watchParts = (): void => {
		if (sizes === null) return;
		sizes.disconnect();
		sizes.observe(frame);
		for (const part of frame.querySelectorAll<HTMLElement>(':scope > [data-dialog-status], :scope > [data-dialog-foot]')) sizes.observe(part);
	};
	watchParts();
	sync();
	const parts = typeof MutationObserver === 'function' ? new MutationObserver(() => { watchParts(); sync(); }) : null;
	parts?.observe(frame, { childList: true });
	return () => { sizes?.disconnect(); parts?.disconnect(); };
}

/** Room the start of a marked part needs in sight to count as seen, as the scroll padding keeps. */
const MARK_START_ROOM = 8;
/** The head of a marked part when it cannot be measured: frame, padding, its title, one line more. */
const MARK_HEAD_FALLBACK = 48;

/**
 * A marked part of a review is a stop for Tab while it is marked: from the first, Tab goes on to the
 * next before it reaches the buttons, so no changed part lies only behind a scroll. It is a group
 * named by its mark and its title (`labelledBy`, ids), so a screen reader says where focus landed.
 * Spread on the part; an unmarked part keeps `tabindex="-1"`.
 */
export function markedPart(labelledBy: string): { 'data-stamp-changed': ''; tabindex: 0; role: 'group'; 'aria-labelledby': string } {
	return { 'data-stamp-changed': '', tabindex: 0, role: 'group', 'aria-labelledby': labelledBy };
}

/** How a marked part shows focus: a ring from the keyboard, nothing from a click. */
export const MARKED_PART_FOCUS = 'outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-bg';

/**
 * How high the head of a marked part is: from its top to the end of the line after the one that
 * holds its changed mark (`[data-mark-badge]`): its title with the mark, then a label such as
 * "Task" or the first line of what it says. A title that wraps puts the mark on a later line, and
 * the head reaches as far. Without a mark, the second line of text. Border and padding count too.
 * Read from the rendered text, as the status line's lines are, so it holds at any zoom and text
 * size; null where nothing can be measured.
 */
export function markHeadHeight(el: HTMLElement): number | null {
	if (typeof document === 'undefined' || typeof document.createRange !== 'function') return null;
	const top = el.getBoundingClientRect().top;
	const range = document.createRange();
	if (typeof range.getClientRects !== 'function') return null;
	const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
	const badge = el.querySelector<HTMLElement>('[data-mark-badge]')?.getBoundingClientRect();
	const badgeTop = badge !== undefined && badge.height > 0 ? badge.top : null;
	const lineEnds: number[] = [];
	// The line the mark stands on: the first that reaches below its top (-1: not read yet).
	const markLine = (): number => (badgeTop === null ? 0 : lineEnds.findIndex((end) => end > badgeTop + 1));
	// Read is enough once the line after the mark's line is closed by a further one.
	const enough = (): boolean => { const at = markLine(); return at >= 0 && lineEnds.length > at + 2; };
	for (let node = walker.nextNode(); node !== null && !enough(); node = walker.nextNode()) {
		if ((node.textContent ?? '').trim() === '') continue;
		range.selectNodeContents(node);
		for (const r of Array.from(range.getClientRects())) {
			if (r.height <= 0) continue;
			const last = lineEnds.length - 1;
			// A box that starts above the end of the line before is on that line (a badge, a value).
			if (last >= 0 && r.top < lineEnds[last]! - 1) lineEnds[last] = Math.max(lineEnds[last]!, r.bottom);
			else lineEnds.push(r.bottom);
		}
	}
	const at = markLine();
	const end = lineEnds[Math.min((at < 0 ? lineEnds.length - 1 : at) + 1, lineEnds.length - 1)];
	return end === undefined ? null : end - top;
}

/**
 * Brings a marked part of the review into sight below the status line and above the foot: its start
 * always, so the owner sees what changed before confirming it, and as much of the rest as fits.
 * A status line that does not stay in sight (longer than it may be to stay, or a low frame) is
 * brought to the top of the frame, with the marked part below it, when the part's head (its title
 * and the line after it) then lies in sight above the foot: the mark reads best with the line that says
 * why it is there. When it does not, the marked part comes first, and the line stays above it, one
 * scroll up. It holds there while the review lays itself out anew (reviewLayoutChanged), until the
 * owner moves it.
 */
export function bringIntoReview(frame: HTMLElement, el: HTMLElement): void {
	place(frame, el);
	holdInReview(frame, el);
}

// The part each frame holds in sight until its owner moves the review, and where it put the frame.
const held = new WeakMap<HTMLElement, { el: HTMLElement; release: () => void; at: number }>();
const OWNER_MOVES = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;

// Held until the owner scrolls, touches, clicks or presses a key in the frame: what they do then is
// theirs. A scroll none of these shows (the scroll bar, the browser's find, a screen reader) is seen
// when the review lays itself out anew: the frame is no longer where it was put.
function holdInReview(frame: HTMLElement, el: HTMLElement): void {
	held.get(frame)?.release();
	const release = (): void => {
		for (const type of OWNER_MOVES) frame.removeEventListener(type, release, true);
		if (held.get(frame)?.release === release) held.delete(frame);
	};
	for (const type of OWNER_MOVES) frame.addEventListener(type, release, { capture: true, passive: true });
	held.set(frame, { el, release, at: frame.scrollTop });
}

/**
 * The review laid itself out anew without its owner (its status line came to stay in sight, or
 * stopped): a part brought into sight is brought again, as long as the owner has not moved since.
 */
export function reviewLayoutChanged(frame: HTMLElement): void {
	const hold = held.get(frame);
	if (hold === undefined) return;
	if (!frame.contains(hold.el) || Math.abs(frame.scrollTop - hold.at) > 1) { hold.release(); return; }
	place(frame, hold.el);
	hold.at = frame.scrollTop;
}

function place(frame: HTMLElement, el: HTMLElement): void {
	syncScrollPadding(frame);
	const status = frame.querySelector<HTMLElement>(':scope > [data-dialog-status]');
	// Offsets in the frame's content, from its padding edge inside its border.
	const origin = frame.getBoundingClientRect().top + frame.clientTop - frame.scrollTop;
	const markRect = el.getBoundingClientRect();
	const markTop = markRect.top - origin;
	const markBottom = markRect.bottom - origin;
	// The band the frame shows between what stays in sight at its top (the line) and its foot.
	const lineHeld = heldHeight(status);
	const footHeld = heldHeight(frame.querySelector<HTMLElement>(':scope > [data-dialog-foot]'));
	const band = frame.clientHeight - lineHeld - footHeld;
	if (status !== null && typeof getComputedStyle === 'function' && getComputedStyle(status).position !== 'sticky') {
		const lineTop = status.getBoundingClientRect().top - origin;
		// Its head, not a sliver of its frame, has to show above the foot.
		const head = Math.min(markRect.height, markHeadHeight(el) ?? MARK_HEAD_FALLBACK);
		if (markTop - lineTop + head <= band) {
			frame.scrollTop = Math.max(0, lineTop);
			return;
		}
	}
	const shownFrom = frame.scrollTop + lineHeld;
	const shownTo = shownFrom + band;
	// The start first: where it is out of the band, above or below, it goes to the band's top.
	const startAtTop = markTop - lineHeld - MARK_START_ROOM;
	if (markTop - MARK_START_ROOM < shownFrom || markTop + MARK_START_ROOM > shownTo) {
		frame.scrollTop = Math.max(0, startAtTop);
		return;
	}
	// The start is in sight: more of the part, if its end is cut, as far as the start stays.
	if (markBottom + MARK_START_ROOM > shownTo) frame.scrollTop = Math.max(0, Math.min(startAtTop, markBottom + MARK_START_ROOM - band - lineHeld));
}
