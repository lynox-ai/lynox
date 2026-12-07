import { describe, expect, it } from 'vitest';
import { maskStructure } from './mask-structure.js';

/** Masks every occurrence of `HIDE` and of `4711`, the way a value mask does. */
const mask = (text: string): string => text.replaceAll('HIDE', '***').replaceAll('4711', '***');

describe('maskStructure', () => {
  it('masks strings at any depth, inside arrays and objects', () => {
    const out = maskStructure({ a: 'x HIDE y', b: [{ c: 'HIDE' }, 'ok'] }, mask);
    expect(out).toEqual({ a: 'x *** y', b: [{ c: '***' }, 'ok'] });
  });

  it('masks an object key and keeps its value under the masked name', () => {
    const out = maskStructure({ HIDE: 'value', other: 1 }, mask);
    expect(out).toEqual({ '***': 'value', other: 1 });
    expect(JSON.stringify(out)).not.toContain('HIDE');
  });

  it('gives a masked key that meets a taken name a #2, #3 suffix and keeps every branch', () => {
    const out = maskStructure({ 'xHIDE': 1, 'x4711': 2, 'x***': 3 }, mask) as Record<string, unknown>;
    expect(out).toEqual({ 'x***': 1, 'x***#2': 2, 'x***#3': 3 });
  });

  it('turns a number whose digits the mask changes into the masked text, and keeps other numbers', () => {
    const out = maskStructure({ pin: 4711, count: 12, cost: 0.5 }, mask);
    expect(out).toEqual({ pin: '***', count: 12, cost: 0.5 });
  });

  it('keeps true, false and null', () => {
    expect(maskStructure({ t: true, f: false, n: null }, mask)).toEqual({ t: true, f: false, n: null });
  });

  it('keeps a __proto__ key as a key of the object, with its value masked', () => {
    const parsed: unknown = JSON.parse('{"input":{"__proto__":{"payload":"HIDE here"},"k":"v"}}');
    const out = maskStructure(parsed, mask);
    expect(JSON.stringify(out)).toBe('{"input":{"__proto__":{"payload":"*** here"},"k":"v"}}');
    const input = (out as { input: object }).input;
    expect(Object.getPrototypeOf(input)).toBe(Object.prototype);
    expect(Object.keys(input)).toEqual(['__proto__', 'k']);
  });

  it('keeps a document whole where the masked value is JSON syntax', () => {
    const syntax = (text: string): string => text.replaceAll(',"runs":', '***').replaceAll('":', '***');
    const doc = { note: 'a ":" b', runs: [1], s: 'x,"runs":y' };
    const out = maskStructure(JSON.parse(JSON.stringify(doc)), syntax);
    expect(JSON.parse(JSON.stringify(out))).toEqual({ note: 'a ***" b', runs: [1], s: 'x***y' });
  });

  it('hands the mask a string unescaped, so a value holding a quote and a newline is found', () => {
    const seen: string[] = [];
    maskStructure(JSON.parse(JSON.stringify({ s: 'a"b\nc' })), (t) => { seen.push(t); return t; });
    expect(seen).toContain('a"b\nc');
  });
});
