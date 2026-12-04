// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest';
import { markHeadHeight } from './dialog-sticky.js';

// The head of a marked part, read from its text as laid out. jsdom lays nothing out: the boxes of
// each text node are set here as a browser reports them, the part's top at 100.

const realRange = document.createRange;
afterEach(() => { document.createRange = realRange; document.body.innerHTML = ''; });

type Box = { top: number; height: number };
function part(texts: Array<{ text: string; boxes: Box[] }>): HTMLElement {
	const el = document.createElement('div');
	for (const t of texts) { const s = document.createElement('span'); s.textContent = t.text; el.appendChild(s); }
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
			{ text: 'Geändert', boxes: [{ top: 108, height: 20 }] },
			{ text: 'AUFGABE', boxes: [{ top: 134, height: 14 }] },
			{ text: 'Liste senden', boxes: [{ top: 150, height: 16 }] },
		]);
		// The mark beside the title is on its line (to 128); the second line ends at 148.
		expect(markHeadHeight(el)).toBe(48);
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
