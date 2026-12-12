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

/** The words of a class string. Classes are separated by whitespace only: quotes, commas
 *  and brackets can stand inside an arbitrary value (`prose-pre:grid-cols-[1fr,2fr]`). */
function words(text: string): string[] {
	return text.split(/\s+/).filter(Boolean);
}

const IDENTIFIER = /[A-Za-z_$][\w$]*/y;
const NEXT_CHAR = /\s*(\S)/y;

/** Reads a string or template literal from its opening quote at `s[i]`. Returns the index
 *  past the closing quote and the class names it holds; a `${…}` is read as an expression. */
function readString(s: string, i: number): [number, string[]] {
	const quote = s[i]!;
	const names: string[] = [];
	let text = '';
	let j = i + 1;
	while (j < s.length && s[j] !== quote) {
		if (s[j] === '\\') {
			text += s[j + 1] ?? '';
			j += 2;
		} else if (quote === '`' && s[j] === '$' && s[j + 1] === '{') {
			names.push(...words(text));
			text = '';
			const [end, inner] = readExpression(s, j + 2);
			names.push(...inner);
			j = end;
		} else {
			text += s[j];
			j += 1;
		}
	}
	names.push(...words(text));
	return [j + 1, names];
}

/** Reads an expression from `s[i]` up to the `}` that closes it, counting the brackets in
 *  between and skipping over string contents and comments. Returns the index past that `}` and the class
 *  names the expression holds: the words of every string and template literal, and every
 *  unquoted key of an object literal (`{ prose: on }`, `{ prose }`). Any other identifier is
 *  a variable, not a class. */
function readExpression(s: string, i: number): [number, string[]] {
	const names: string[] = [];
	const open: string[] = [];
	let keyPosition = false;
	let j = i;
	while (j < s.length) {
		const c = s[j]!;
		if (c === '/' && (s[j + 1] === '/' || s[j + 1] === '*')) {
			const close = s[j + 1] === '/' ? '\n' : '*/';
			const end = s.indexOf(close, j + 2);
			j = end === -1 ? s.length : end + close.length;
			continue;
		}
		if (c === '"' || c === "'" || c === '`') {
			const [end, inner] = readString(s, j);
			names.push(...inner);
			j = end;
			keyPosition = false;
			continue;
		}
		if (c === '}' && open.length === 0) return [j + 1, names];
		if (c === '{' || c === '[' || c === '(') {
			open.push(c);
			keyPosition = c === '{';
			j += 1;
			continue;
		}
		if (c === '}' || c === ']' || c === ')') {
			open.pop();
			keyPosition = false;
			j += 1;
			continue;
		}
		if (c === ',') {
			keyPosition = open.at(-1) === '{';
			j += 1;
			continue;
		}
		IDENTIFIER.lastIndex = j;
		const id = IDENTIFIER.exec(s)?.[0];
		if (id) {
			NEXT_CHAR.lastIndex = j + id.length;
			const after = NEXT_CHAR.exec(s)?.[1];
			if (keyPosition && (after === ':' || after === ',' || after === '}')) names.push(id);
			keyPosition = false;
			j += id.length;
			continue;
		}
		if (!/\s/.test(c)) keyPosition = false;
		j += 1;
	}
	return [j, names];
}

/** Reads a quoted attribute value from its opening quote at `s[i]`: the words outside
 *  braces, and the class names of every `{…}` (or `${…}`) inside it. */
function readAttribute(s: string, i: number): [number, string[]] {
	const quote = s[i]!;
	const names: string[] = [];
	let text = '';
	let j = i + 1;
	while (j < s.length && s[j] !== quote) {
		if (s[j] === '{') {
			names.push(...words(text.replace(/\$$/, '')));
			text = '';
			const [end, inner] = readExpression(s, j + 1);
			names.push(...inner);
			j = end;
		} else {
			text += s[j];
			j += 1;
		}
	}
	names.push(...words(text));
	return [j + 1, names];
}

/** The class tokens of a text, markup comments removed: every `class="…"`, `class='…'` and
 *  `class={…}` value, and every `class:name` directive. */
function classTokens(text: string): string[] {
	const markup = text.replace(/<!--[\s\S]*?-->/g, '');
	const tokens = [...markup.matchAll(/\bclass=(["'{])/g)].flatMap((m) => {
		const at = m.index + 'class='.length;
		return (m[1] === '{' ? readExpression(markup, at + 1) : readAttribute(markup, at))[1];
	});
	const directives = [...markup.matchAll(/\bclass:([^\s=>/{}]+)/g)].map((m) => m[1]!);
	return [...tokens, ...directives];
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

const verdicts = new Map<string, boolean>();

/** Whether a class changes the compiled stylesheet at all. The compiler keeps every
 *  candidate it has seen, so a class is judged once, against the output just before it
 *  was first seen; asked again, the first answer stands. */
function compiles(token: string): boolean {
	const known = verdicts.get(token);
	if (known !== undefined) return known;
	const before = build([]);
	const verdict = build([token]) !== before;
	verdicts.set(token, verdict);
	return verdict;
}

/** The prose classes of a text that compile to nothing. */
function deadProse(text: string): string[] {
	return classTokens(text).filter((token) => isProse(token) && !compiles(token));
}

describe('typography classes in the web UI', () => {
	it('positive control: the real stylesheet compiles, a known utility adds CSS and a made-up one adds none', () => {
		expect(build([]).length).toBeGreaterThan(0);
		expect(compiles('max-w-none')).toBe(true);
		expect(compiles('zz-not-a-utility')).toBe(false);
		expect(compiles('max-w-none')).toBe(true);
	});

	it('control: the token reader finds classes in every attribute form and template strings, and skips comments', () => {
		expect(classTokens('<div class="a prose  b"></div>')).toEqual(['a', 'prose', 'b']);
		expect(classTokens('`<div class="x prose-invert">${y}</div>`')).toEqual(['x', 'prose-invert']);
		expect(classTokens("<div class='prose-sm'></div>")).toEqual(['prose-sm']);
		expect(classTokens('<div class="a {x ? \'prose-sm\' : \'\'}"></div>')).toContain('prose-sm');
		expect(classTokens("<div class={x ? 'prose' : 'b'}></div>")).toContain('prose');
		expect(classTokens("<div class={['a', x && 'prose-lg']}></div>")).toContain('prose-lg');
		expect(classTokens('<div class:prose-invert={x}></div>')).toEqual(['prose-invert']);
		expect(classTokens('<div class="prose-pre:rounded-[var(--r)]"></div>')).toEqual(['prose-pre:rounded-[var(--r)]']);
		expect(classTokens('<div class="a {x ? "prose" : ""}"></div>')).toEqual(['a', 'prose']);
		expect(classTokens('<div class={`a ${x} prose-sm`}></div>')).toEqual(['a', 'prose-sm']);
		expect(classTokens("<div class={x ? `${y}` : 'prose'}></div>")).toEqual(['prose']);
		expect(classTokens("<div class={{ prose: on, 'prose-invert': dark }}></div>")).toEqual(['prose', 'prose-invert']);
		expect(classTokens('<div class={[a, { prose }]}></div>')).toEqual(['prose']);
		expect(classTokens("<div class={[{ a: x }, 'prose']}></div>")).toEqual(['a', 'prose']);
		expect(classTokens("<div class={[ // don't {\n 'prose' ]}></div>")).toEqual(['prose']);
		expect(classTokens("<div class={[/* { ' */ 'prose-sm']}></div>")).toEqual(['prose-sm']);
		expect(classTokens("<div class={'font-[\\'Inter\\'] prose'}></div>")).toEqual(["font-['Inter']", 'prose']);
		expect(classTokens('<div class={{ prose, a }}></div>')).toEqual(['prose', 'a']);
		expect(classTokens('<div class="a ${x} b"></div>')).toEqual(['a', 'b']);
		expect(classTokens("<div class={x ? prose : 'b'}></div>")).toEqual(['b']);
		const arbitrary = "[&_p]:prose-sm prose-headings:font-['Inter'] prose-pre:grid-cols-[1fr,2fr]";
		expect(classTokens(`<div class="${arbitrary}"></div>`)).toEqual(arbitrary.split(' '));
		expect(classTokens('<!-- class="prose" -->')).toEqual([]);
		expect(['prose', 'prose-sm', 'hover:prose-a:underline'].every(isProse)).toBe(true);
		expect(['proses', 'max-w-prose', 'text-prose'].some(isProse)).toBe(false);
	});

	it('control: the walk reaches the components, and the whole check flags a dead prose class, once per use', () => {
		const files = sources(SRC).map((file) => file.slice(SRC.length + 1));
		expect(files).toContain(join('lib', 'components', 'MarkdownRenderer.svelte'));
		expect(files.filter((file) => file.endsWith('.svelte')).length).toBeGreaterThan(50);
		const text = '<a class="prose-zz-none"></a><b class="max-w-none prose-zz-none"></b>';
		expect(deadProse(text)).toEqual(['prose-zz-none', 'prose-zz-none']);
	});

	it('⭐ no prose class in a source file compiles to nothing', () => {
		const dead = sources(SRC).flatMap((file) =>
			deadProse(readFileSync(file, 'utf-8')).map((token) => `${file.slice(SRC.length + 1)}: ${token}`),
		);
		expect(dead).toEqual([]);
	});
});
