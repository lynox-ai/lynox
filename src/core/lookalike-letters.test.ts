import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import { LOOKALIKE_LETTERS, LOOKALIKE_SHA256 } from './lookalike-letters.js';

const PAIRS = Object.entries(LOOKALIKE_LETTERS).flatMap(([to, from]) => [...from].map((c): [string, string] => [c, to]));

describe('the letters that look like a plain Latin one', () => {
  it('are the subset the header names', () => {
    const lines = PAIRS.map(([c, to]): [number, string] => [c.codePointAt(0)!, to]).sort((a, b) => a[0] - b[0])
      .map(([cp, to]) => `${cp.toString(16).toUpperCase().padStart(4, '0')} ${to}`);
    expect(createHash('sha256').update(lines.join('\n')).digest('hex')).toBe(LOOKALIKE_SHA256);
    const header = readFileSync(new URL('./lookalike-letters.ts', import.meta.url), 'utf8').split('*/')[0]!;
    expect(header).toContain(`by code point): ${LOOKALIKE_SHA256}`);
    expect(header).toContain('Unicode, Inc.');
  });

  it('hold the Cyrillic and Greek letters every reader takes for Latin ones', () => {
    // Written by hand, so an empty or wrong extraction fails.
    const must: [string, string][] = [
      ['\u0430', 'a'], ['\u0410', 'a'], ['\u0441', 'c'], ['\u0421', 'c'], ['\u0435', 'e'], ['\u0415', 'e'],
      ['\u0456', 'i'], ['\u0406', 'i'], ['\u043e', 'o'], ['\u041e', 'o'], ['\u0440', 'p'], ['\u0420', 'p'],
      ['\u0445', 'x'], ['\u0425', 'x'], ['\u0443', 'y'], ['\u0423', 'y'],
      ['\u03b1', 'a'], ['\u0391', 'a'], ['\u0395', 'e'], ['\u03b9', 'i'], ['\u0399', 'i'], ['\u03bf', 'o'], ['\u039f', 'o'],
      ['\u03c1', 'p'], ['\u03a1', 'p'], ['\u03a7', 'x'], ['\u03a5', 'y'],
    ];
    const map = new Map(PAIRS);
    for (const [c, to] of must) expect(map.get(c), c).toBe(to);
  });

  it('never change plain Latin text: each is one letter outside ASCII, taken for one letter a to z, once', () => {
    expect(PAIRS.length).toBeGreaterThan(300);
    for (const [c, to] of PAIRS) {
      expect(c, to).toMatch(/^\p{L}$/u);
      expect(c.codePointAt(0)!, to).toBeGreaterThan(0x7f);
      expect(to, c).toMatch(/^[a-z]$/);
    }
    expect(new Set(PAIRS.map(([c]) => c)).size).toBe(PAIRS.length);
  });
});
