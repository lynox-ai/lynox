import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { compile } from 'tailwindcss';

/**
 * A `prose-*` class in a template must produce CSS, or it must not be there.
 *
 * The typography classes (`prose`, `prose-invert`, `prose-a:underline`, …) only
 * compile when the stylesheet loads a typography plugin. Without one they compile
 * to nothing, and a reader of the template believes a style is applied that is not
 * (a link once looked like body text for exactly that reason). So this file does
 * not ask whether a class is written; it compiles the package's real stylesheet
 * with Tailwind and asks whether each prose class found in a `class` attribute
 * changes the output. Loading the plugin later makes the classes compile, and
 * this test then lets them stand.
 */
const SRC = join(__dirname, '..', '..');
/** What a stylesheet's `@plugin` resolves to, typed as the compiler expects it. */
type LoadedModule = Awaited<ReturnType<NonNullable<NonNullable<Parameters<typeof compile>[1]>['loadModule']>>>['module'];
const require = createRequire(import.meta.url);

/** Every source file a class attribute can live in, tests excluded. */
function sources(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) return sources(path);
		if (/\.test\.ts$/.test(entry.name)) return [];
		return /\.(svelte|ts)$/.test(entry.name) ? [path] : [];
	});
}

/** The class tokens of every `class="…"` attribute in a text, markup comments removed. */
function classTokens(text: string): string[] {
	const markup = text.replace(/<!--[\s\S]*?-->/g, '');
	return [...markup.matchAll(/\bclass="([^"]*)"/g)].flatMap((m) => m[1]!.split(/\s+/).filter(Boolean));
}

/** A typography class, with or without variants in front of it (`hover:prose-a:…`). */
function isProse(token: string): boolean {
	return /(^|:)prose(-|$)/.test(token);
}

let build: (candidates: string[]) => string = () => '';

beforeAll(async () => {
	const css = readFileSync(join(SRC, 'app.css'), 'utf-8');
	const compiler = await compile(css, {
		base: SRC,
		loadStylesheet: async (id: string, base: string) => {
			const path = require.resolve(id === 'tailwindcss' ? 'tailwindcss/index.css' : id, { paths: [base] });
			return { path, base: dirname(path), content: readFileSync(path, 'utf-8') };
		},
		loadModule: async (id: string, base: string) => {
			const path = require.resolve(id, { paths: [base] });
			const mod = (await import(pathToFileURL(path).href)) as { default: unknown };
			return { path, base: dirname(path), module: mod.default as LoadedModule };
		},
	});
	build = (candidates) => compiler.build(candidates);
});

/** Whether a class changes the compiled stylesheet at all. The compiler keeps every
 *  candidate it has seen, so the comparison is against its output just before. */
function compiles(token: string): boolean {
	const before = build([]);
	return build([token]) !== before;
}

describe('typography classes in the web UI', () => {
	it('positive control: the real stylesheet compiles, a known utility adds CSS and a made-up one adds none', () => {
		expect(build([]).length).toBeGreaterThan(0);
		expect(compiles('max-w-none')).toBe(true);
		expect(compiles('zz-not-a-utility')).toBe(false);
	});

	it('control: the token reader finds classes in attributes and template strings, and skips comments', () => {
		expect(classTokens('<div class="a prose  b"></div>')).toEqual(['a', 'prose', 'b']);
		expect(classTokens('`<div class="x prose-invert">${y}</div>`')).toEqual(['x', 'prose-invert']);
		expect(classTokens('<!-- class="prose" -->')).toEqual([]);
		expect(['prose', 'prose-sm', 'hover:prose-a:underline'].every(isProse)).toBe(true);
		expect(['proses', 'max-w-prose', 'text-prose'].some(isProse)).toBe(false);
	});

	it('⭐ no prose class in a source file compiles to nothing', () => {
		const dead = sources(SRC).flatMap((file) =>
			classTokens(readFileSync(file, 'utf-8'))
				.filter((token) => isProse(token) && !compiles(token))
				.map((token) => `${file.slice(SRC.length + 1)}: ${token}`),
		);
		expect(dead).toEqual([]);
	});
});
