import { describe, it, expect } from 'vitest';
import { visibleText } from './visible-text.js';

describe('visibleText: the typed text of a printed code point', () => {
	const c = (point: number): string => String.fromCodePoint(point);
	const OPEN = c(0x27E8);
	const CLOSE = c(0x27E9);
	const typed = (hex: string): string => `${OPEN}U+${hex}${CLOSE}`;
	const printedOpen = typed('27E8');

	it('prints the typed text apart from the real character, so the two never read alike', () => {
		const real = visibleText(`Invoice ${c(0x202E)}fdp.exe`);
		const asTyped = visibleText(`Invoice ${typed('202E')}fdp.exe`);
		expect(real).toBe(`Invoice ${typed('202E')}fdp.exe`);
		expect(asTyped).toBe(`Invoice ${printedOpen}U+202E${CLOSE}fdp.exe`);
		expect(asTyped).not.toBe(real);
	});

	it('prints the bracket also when a character inside the typed text is allowed in place and not printed', () => {
		expect(visibleText(`${OPEN}U+FE${c(0xAD)}FF${CLOSE}`)).toBe(`${printedOpen}U+FE${c(0xAD)}FF${CLOSE}`);
		expect(visibleText(`${OPEN}U+202E${c(0x200E)}${CLOSE}`)).toBe(`${printedOpen}U+202E${c(0x200E)}${CLOSE}`);
	});

	it('prints it in an address too, and after a character outside the basic plane', () => {
		expect(visibleText(`a${typed('200B')}@example.com`, { inPlace: false })).toBe(`a${printedOpen}U+200B${CLOSE}@example.com`);
		expect(visibleText(`${c(0x1F600)}${typed('200b')}`)).toBe(`${c(0x1F600)}${printedOpen}U+200b${CLOSE}`);
	});

	it('prints every opening bracket and leaves the closing one and text with neither as it is', () => {
		expect(visibleText(`a ${OPEN} b ${CLOSE}`)).toBe(`a ${printedOpen} b ${CLOSE}`);
		for (const plain of [`a ${CLOSE} b`, 'plain text']) expect(visibleText(plain)).toBe(plain);
	});
});
