import { describe, it, expect, afterEach, vi } from 'vitest';

// A browser without `Intl.Segmenter` (older Firefox) must still load the value rule, which every
// value kept whole and the shell banner draw with, and still glue a hyphen to a whole character.
const real = Intl.Segmenter;
afterEach(() => { (Intl as { Segmenter: unknown }).Segmenter = real; vi.resetModules(); });

describe('the value rule without Intl.Segmenter', () => {
	it('loads, and glues a hyphen to the whole code point after it', async () => {
		(Intl as { Segmenter: unknown }).Segmenter = undefined;
		vi.resetModules();
		const { hyphenGlued } = await import('./value-breaks.js');
		const cart = String.fromCodePoint(0x1f6d2);
		expect(hyphenGlued(`x-${cart}y`)).toEqual([{ text: 'x', glued: false }, { text: `-${cart}`, glued: true }, { text: 'y', glued: false }]);
		expect(hyphenGlued('acme-store')).toEqual([{ text: 'acme', glued: false }, { text: '-s', glued: true }, { text: 'tore', glued: false }]);
	});
});
