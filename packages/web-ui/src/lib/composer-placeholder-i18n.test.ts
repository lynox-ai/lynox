import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * The chat field's placeholder while a run is going. The field is narrow on a phone, and a
 * placeholder that wraps has its second line cut off. The field's everyday placeholders,
 * `chat.placeholder` and `chat.placeholder_answer`, fit there, so the one during a run is
 * held to their length: no longer than the longer of the two, in each language.
 *
 * Read as text: importing `i18n.svelte.ts` outside Svelte throws on `$state`.
 */
const i18n = readFileSync(fileURLToPath(new URL('./i18n.svelte.ts', import.meta.url)), 'utf8');

function text(key: string, lang: 'de' | 'en'): string {
	const lines = i18n.split('\n').filter((l) => l.includes(`'${key}':`));
	expect(lines, `exactly one i18n entry ${key}`).toHaveLength(1);
	const m = new RegExp(`\\b${lang}:\\s*'((?:[^'\\\\]|\\\\.)*)'`).exec(lines[0] ?? '');
	expect(m, `${key} has a ${lang} text`).not.toBeNull();
	return (m?.[1] ?? '').replace(/\\(.)/g, '$1');
}

describe('the chat field during a run', () => {
	for (const lang of ['de', 'en'] as const) {
		it(`says no more than the field's other placeholders say (${lang})`, () => {
			const running = text('chat.placeholder_streaming', lang);
			const longest = Math.max(text('chat.placeholder', lang).length, text('chat.placeholder_answer', lang).length);
			expect(running.length).toBeGreaterThan(0);
			expect(running.length).toBeLessThanOrEqual(longest);
		});
	}
});
