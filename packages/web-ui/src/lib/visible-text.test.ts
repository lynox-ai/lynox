import { describe, it, expect } from 'vitest';
import { visibleText } from './visible-text.js';

describe('visibleText: the typed text of a printed code point', () => {
	const c = (point: number): string => String.fromCodePoint(point);
	const OPEN = c(0x27E8);
	const CLOSE = c(0x27E9);
	const typed = (hex: string): string => `${OPEN}U+${hex}${CLOSE}`;

	it('prints the typed text apart from the real character, so the two never read alike', () => {
		const real = visibleText(`Invoice ${c(0x202E)}fdp.exe`);
		const asTyped = visibleText(`Invoice ${typed('202E')}fdp.exe`);
		expect(real).toBe(`Invoice ${typed('202E')}fdp.exe`);
		expect(asTyped).toBe(`Invoice ${typed('27E8')}U+202E${CLOSE}fdp.exe`);
		expect(asTyped).not.toBe(real);
	});

	it('prints it in an address too, and after a character outside the basic plane', () => {
		expect(visibleText(`a${typed('200B')}@example.com`, { inPlace: false })).toBe(`a${typed('27E8')}U+200B${CLOSE}@example.com`);
		expect(visibleText(`${c(0x1F600)}${typed('200b')}`)).toBe(`${c(0x1F600)}${typed('27E8')}U+200b${CLOSE}`);
	});

	it('leaves a bracket that starts nothing of the kind, and text with neither as it is', () => {
		for (const plain of [`${OPEN}U+20${CLOSE}`, `${OPEN}U+1234567${CLOSE}`, `${OPEN}U+202E`, `a ${OPEN} b ${CLOSE}`, 'plain text']) expect(visibleText(plain)).toBe(plain);
	});
});
