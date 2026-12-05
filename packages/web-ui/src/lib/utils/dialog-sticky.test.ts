// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest';
import { bringIntoReview, markHeadHeight, reviewLayoutChanged } from './dialog-sticky.js';

// The head of a marked part, read from its text as laid out. jsdom lays nothing out: the boxes of
// each text node are set here as a browser reports them, the part's top at 100.

const realRange = document.createRange;
afterEach(() => { document.createRange = realRange; document.body.innerHTML = ''; });

type Box = { top: number; height: number };
// `badge`: the text is the part's changed mark, a box of its own as tall as its first text box.
function part(texts: Array<{ text: string; boxes: Box[]; badge?: true }>): HTMLElement {
	const el = document.createElement('div');
	for (const t of texts) {
		const s = document.createElement('span');
		s.textContent = t.text;
		if (t.badge) {
			s.setAttribute('data-mark-badge', '');
			const b = t.boxes[0]!;
			s.getBoundingClientRect = () => ({ x: 0, y: b.top, top: b.top, left: 0, right: 0, bottom: b.top + b.height, width: 0, height: b.height, toJSON: () => ({}) }) as DOMRect;
		}
		el.appendChild(s);
	}
	document.body.appendChild(el);
	el.getBoundingClientRect = () => ({ x: 0, y: 100, top: 100, left: 0, right: 0, bottom: 400, width: 0, height: 300, toJSON: () => ({}) }) as DOMRect;
	let current: Node | null = null;
	document.createRange = (() => ({
		selectNodeContents: (n: Node) => { current = n; },
		getClientRects: () => (texts.find((t) => t.text === current?.textContent)?.boxes ?? []).map((b) => ({ top: b.top, bottom: b.top + b.height, height: b.height })),
	})) as unknown as typeof document.createRange;
	return el;
}

describe('the head of a marked part', () => {
	it('ends with its second line of text: the title with its mark, then the line after it (here the label)', () => {
		const el = part([
			{ text: 'Schritt s2', boxes: [{ top: 110, height: 16 }] },
			{ text: 'Geändert', boxes: [{ top: 108, height: 20 }], badge: true },
			{ text: 'AUFGABE', boxes: [{ top: 134, height: 14 }] },
			{ text: 'Liste senden', boxes: [{ top: 150, height: 16 }] },
		]);
		// The mark beside the title is on its line (to 128); the second line ends at 148.
		expect(markHeadHeight(el)).toBe(48);
	});

	it('a title that wraps puts its mark on a later line, and the head reaches to the line after that one', () => {
		const el = part([
			{ text: 'Schritt', boxes: [{ top: 100, height: 16 }] },
			{ text: 'ein-sehr-langer-schritt', boxes: [{ top: 100, height: 16 }, { top: 120, height: 16 }] },
			{ text: 'Geändert', boxes: [{ top: 140, height: 20 }], badge: true },
			{ text: 'AUFGABE', boxes: [{ top: 164, height: 14 }] },
			{ text: 'Liste senden', boxes: [{ top: 180, height: 16 }] },
		]);
		// Lines end at 116, 136, 160 (the mark's), 178: the head ends with the label, not the title's second line.
		expect(markHeadHeight(el)).toBe(78);
	});

	it('the mark stands on the line it starts within: a line ending a pixel below its top is not its line', () => {
		const el = part([
			{ text: 'Titel', boxes: [{ top: 100, height: 20 }] },
			{ text: 'Geändert', boxes: [{ top: 119, height: 16 }], badge: true },
			{ text: 'Zeile', boxes: [{ top: 140, height: 16 }] },
			{ text: 'Rest', boxes: [{ top: 160, height: 16 }] },
		]);
		// The mark starts 1px above the first line's end (120), so on the second line (to 135); the head ends with the third.
		expect(markHeadHeight(el)).toBe(56);
	});

	it('a mark that is not laid out counts as none: the head is the second line', () => {
		const el = part([
			{ text: 'Titel', boxes: [{ top: 100, height: 16 }] },
			{ text: 'Geändert', boxes: [{ top: 140, height: 0 }], badge: true },
			{ text: 'Zeile', boxes: [{ top: 120, height: 16 }] },
			{ text: 'Rest', boxes: [{ top: 140, height: 16 }] },
		]);
		expect(markHeadHeight(el)).toBe(36);
	});

	it('a text that wraps gives its lines one by one', () => {
		const el = part([{ text: 'Ein langer Satz über zwei Zeilen', boxes: [{ top: 104, height: 16 }, { top: 120, height: 16 }, { top: 136, height: 16 }] }]);
		expect(markHeadHeight(el)).toBe(36);
	});

	it('a box that starts more than a pixel above the end of the line before is on that line; one starting a pixel above it begins the next', () => {
		const same = part([{ text: 'Titel', boxes: [{ top: 100, height: 16 }] }, { text: 'Marke', boxes: [{ top: 114, height: 4 }] }, { text: 'Zeile', boxes: [{ top: 130, height: 16 }] }]);
		expect(markHeadHeight(same)).toBe(46);
		// A third line after it: had the second been put on the first, the head would end at the third.
		const next = part([{ text: 'Titel', boxes: [{ top: 100, height: 16 }] }, { text: 'Zeile', boxes: [{ top: 115, height: 16 }] }, { text: 'Rest', boxes: [{ top: 140, height: 16 }] }]);
		expect(markHeadHeight(next)).toBe(31);
	});

	it('a part with one line of text has that line as its head', () => {
		expect(markHeadHeight(part([{ text: 'Geändert', boxes: [{ top: 106, height: 20 }] }]))).toBe(26);
	});

	it('blank text and empty boxes are no lines; with nothing else, nothing is measured', () => {
		expect(markHeadHeight(part([{ text: '   ', boxes: [{ top: 104, height: 16 }] }, { text: 'x', boxes: [{ top: 104, height: 0 }] }]))).toBeNull();
	});
});

// A review laid out as a browser reports it: the frame 300 high at the top of the page, its status line
// at the top of its content (not staying in sight), a marked part at `at` in the content, 100 high.
function review(at: number): { frame: HTMLElement; el: HTMLElement; move: (to: number) => void } {
	const frame = document.createElement('div');
	const status = document.createElement('div');
	status.setAttribute('data-dialog-status', '');
	const el = document.createElement('div');
	frame.append(status, el);
	document.body.appendChild(frame);
	let scrollTop = 0;
	let markAt = at;
	Object.defineProperty(frame, 'scrollTop', { configurable: true, get: () => scrollTop, set: (v: number) => { scrollTop = v; } });
	Object.defineProperty(frame, 'clientHeight', { configurable: true, get: () => 300 });
	const rect = (top: number, height: number): DOMRect => ({ x: 0, y: top, top, left: 0, right: 0, bottom: top + height, width: 0, height, toJSON: () => ({}) }) as DOMRect;
	frame.getBoundingClientRect = () => rect(0, 300);
	status.getBoundingClientRect = () => rect(-scrollTop, 40);
	el.getBoundingClientRect = () => rect(markAt - scrollTop, 100);
	return { frame, el, move: (to) => { markAt = to; } };
}

describe('a marked part brought into sight', () => {
	it('is brought again when the review lays itself out anew, until the owner moves it', () => {
		const { frame, el, move } = review(400);
		bringIntoReview(frame, el);
		// Its start goes to the top of what the frame shows, with room above it.
		expect(frame.scrollTop).toBe(392);
		move(380);
		reviewLayoutChanged(frame);
		expect(frame.scrollTop).toBe(372);
		frame.dispatchEvent(new Event('wheel'));
		move(360);
		reviewLayoutChanged(frame);
		expect(frame.scrollTop).toBe(372);
	});

	it('is let go by every move of the owner: a scroll, a touch, a click, a key, also from inside the part where it goes no further', () => {
		for (const type of ['wheel', 'touchstart', 'pointerdown', 'keydown']) {
			const { frame, el, move } = review(400);
			bringIntoReview(frame, el);
			// A button in the part (a list that folds) may keep the event to itself; the frame sees it first.
			el.addEventListener(type, (e) => e.stopPropagation());
			el.dispatchEvent(new Event(type, { bubbles: true }));
			move(380);
			reviewLayoutChanged(frame);
			expect(frame.scrollTop, type).toBe(392);
			frame.remove();
		}
	});

	it('is let go when it leaves the review, and a frame that brought nothing is not moved', () => {
		const { frame, el, move } = review(400);
		reviewLayoutChanged(frame);
		expect(frame.scrollTop).toBe(0);
		bringIntoReview(frame, el);
		el.remove();
		move(380);
		reviewLayoutChanged(frame);
		expect(frame.scrollTop).toBe(392);
		// Gone for good: put back, it is not brought again either.
		frame.appendChild(el);
		reviewLayoutChanged(frame);
		expect(frame.scrollTop).toBe(392);
	});

	it('a part brought later lets go of the one held before, and leaves none of its listeners behind', () => {
		const { frame, el } = review(400);
		const removed: string[] = [];
		const realRemove = frame.removeEventListener.bind(frame);
		frame.removeEventListener = ((type: string, fn: EventListenerOrEventListenerObject, o?: boolean | EventListenerOptions) => { removed.push(type); realRemove(type, fn, o); }) as typeof frame.removeEventListener;
		bringIntoReview(frame, el);
		expect(removed).toEqual([]);
		bringIntoReview(frame, el);
		expect(removed.sort()).toEqual(['keydown', 'pointerdown', 'touchstart', 'wheel']);
	});

	it('a part brought later replaces the one held before', () => {
		const { frame, el, move } = review(400);
		bringIntoReview(frame, el);
		const other = document.createElement('div');
		frame.appendChild(other);
		other.getBoundingClientRect = () => ({ x: 0, y: 600 - frame.scrollTop, top: 600 - frame.scrollTop, left: 0, right: 0, bottom: 700 - frame.scrollTop, width: 0, height: 100, toJSON: () => ({}) }) as DOMRect;
		bringIntoReview(frame, other);
		// Its start is in sight already; its end is brought up to the frame's bottom.
		expect(frame.scrollTop).toBe(408);
		// Were the first still held, it would be brought back up (to 92).
		move(100);
		reviewLayoutChanged(frame);
		expect(frame.scrollTop).toBe(408);
	});
});
