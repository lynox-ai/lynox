// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { renderSanitizedMarkdown } from './markdown-render.js';
import { checkedFragment, insertChecked, shownAddress, targetKey, type LinkPolicy, type UncheckedWords } from './allowed-targets.js';
import { printedMarkdownBody } from './artifact-print.js';

const WORDS: UncheckedWords = {
	link: (text, address) => `${text} (${address}, not checked)`,
	bare: (address) => `${address} (not checked)`,
	image: (address) => `(Image: ${address}, not checked)`,
};
const GIVEN = 'https://given.example/r';
const allowed = (...a: string[]): LinkPolicy => ({ links: 'checked', allowed: new Set(a.map((x) => targetKey(x)!)) });

/** The chat's own path: marked + DOMPurify, then the check on the nodes that are inserted. */
function rendered(md: string, policy: LinkPolicy): HTMLElement {
	const host = document.createElement('div');
	host.append(checkedFragment(renderSanitizedMarkdown(md), policy, WORDS, document));
	return host;
}

/** Every address the rendered nodes would load or open, read from the attributes themselves. */
function targets(root: ParentNode): string[] {
	const out: string[] = [];
	for (const el of Array.from(root.querySelectorAll('*'))) {
		for (const attr of Array.from(el.attributes)) {
			if (['href', 'xlink:href', 'src', 'poster', 'background', 'action', 'formaction', 'data', 'ping', 'cite'].includes(attr.name)) out.push(attr.value);
			if (attr.name === 'srcset') out.push(...attr.value.split(',').map((e) => e.trim().split(/\s+/)[0]!));
			if (attr.name === 'style') out.push(...[...attr.value.matchAll(/url\(\s*['"]?([^'")]*)/g)].map((m) => m[1]!));
		}
		if (el.localName === 'style') out.push(...[...(el.textContent ?? '').matchAll(/url\(\s*['"]?([^'")]*)|@import\s+['"]([^'"]*)/g)].map((m) => (m[1] ?? m[2])!));
	}
	return out;
}

/** Inputs from the three review rounds on the earlier filter, and the classes the last one named. */
const BYPASSES: Array<[string, string]> = [
	['inline', '[x](https://evil.example/p)'],
	['reference with definition', '[x][1]\n\n[1]: https://evil.example/p'],
	['autolink', '<https://evil.example/p>'],
	['bare url', 'see https://evil.example/p now'],
	['bare www', 'see www.evil.example/p'],
	['www glued in a word', 'https://x.example/awww.evil.example/p'],
	['rebuilt www', 'see wwwww.w.evil.example'],
	['rebuilt scheme', 'htthttps://ps://evil.example'],
	['mail address', 'write to a@b_c.example and x@evil._a.com'],
	['mailto autolink', '<mailto:x@evil.example>'],
	['html anchor', '<a href="https://evil.example/p">x</a>'],
	['data-href decoy', '<a data-href="https://given.example/r" href="https://evil.example">x</a>'],
	['entity in user info', '[x](https://evil.example&sol;@given.example/r)'],
	['quote after given', "https://given.example/r'@3232235777/"],
	['lt after given', 'https://given.example/r<x@evil.example'],
	['title with a link, escaped bracket', '\\[t](https://given.example/r "[a](https://evil.example)")'],
	['title broken by a code span', '`x [t](https://given.example/r "` [a](https://evil.example) `")'],
	['title broken by a blank line', '[t](https://given.example/r "x\n\n[a](https://evil.example)")'],
	['title broken by a table cell', '| a | b |\n|---|---|\n| [t](https://given.example/r "x | [e](https://evil.example)") | y |'],
	['definition inside a paragraph', 'Sources:\n[g]: https://given.example/r "[a](https://evil.example)"'],
	['reference link then inline', '[t]: https://given.example/r\n\n[x][t](https://given.example/r "[a](https://evil.example)")'],
	['relative target', '[x](given.example/r) [y](/given.example/r) [z](www.given.example/r)'],
	['image', '![x](https://evil.example/p.png)'],
	['html img', '<img src="https://evil.example/p.png">'],
	['srcset', '<img srcset="https://evil.example/a.png 1x, https://evil.example/b.png 2x">'],
	['area', '<map name="m"><area href="https://evil.example/p" shape="rect" coords="0,0,1,1"></map>'],
	['svg href', '<svg><a href="https://evil.example/p"><text>x</text></a><image href="https://evil.example/i.png"/></svg>'],
	['style url', '<p style="background:url(https://evil.example/p.png)">x</p>'],
	['background attribute', '<table background="https://evil.example/p.png"><tr><td>x</td></tr></table>'],
	['form', '<form action="https://evil.example/p"><button>go</button></form>'],
	['unicode spaces after a known address', '<a href="https://given.example/r\u00a0\u2003x\u3000">x</a>'],
	['scheme without slashes', '<a href="https:given.example/r">x</a>'],
	['css escape', '<p style="background:\\75 rl(https://evil.example/p.png)">x</p>'],
	['css image-set string', '<p style="background-image:image-set(\'https://evil.example/p.png\' 1x)">x</p>'],
	['kept anchor with style', '<a href="https://given.example/r" style="background:url(https://evil.example/p.png)">x</a>'],
];

describe('the chat renders a link or image only to a target its conversation knows', () => {
	for (const [name, md] of BYPASSES) {
		it(`${name}: no target outside the set`, () => {
			const root = rendered(md, allowed(GIVEN));
			expect(targets(root).filter((t) => t !== GIVEN && !t.startsWith('#'))).toEqual([]);
		});
	}

	it('positive control: unchecked, these inputs do render targets outside the set', () => {
		const unchecked = BYPASSES.filter(([, md]) => targets(rendered(md, { links: 'foreign' })).some((t) => t !== GIVEN && !t.startsWith('#')));
		expect(unchecked.length).toBeGreaterThanOrEqual(25);
	});

	it('a known target stays a link, by each source alike', () => {
		const root = rendered('[the report](https://given.example/r) and https://given.example/r', allowed(GIVEN));
		expect(Array.from(root.querySelectorAll('a')).map((a) => a.getAttribute('href'))).toEqual([GIVEN, GIVEN]);
	});

	it('a target that differs in its query, scheme or port is not the known one', () => {
		const root = rendered('[a](https://given.example/r?x=1) [b](http://given.example/r) [c](https://given.example:8443/r)', allowed(GIVEN));
		expect(root.querySelectorAll('a')).toHaveLength(0);
	});

	it('shows an unknown link as its words, the address and the note', () => {
		expect(rendered('see [the price](https://www.evil.example/p?d=1)', allowed()).textContent?.trim()).toBe('see the price (evil.example/p?d=1, not checked)');
		expect(rendered('see https://evil.example/p', allowed()).textContent?.trim()).toBe('see evil.example/p (not checked)');
	});

	it('keeps an image\'s alt text before the note, as a link keeps its words', () => {
		expect(rendered('see ![the chart](https://evil.example/c.png)', allowed()).textContent?.trim()).toBe('see the chart (Image: evil.example/c.png, not checked)');
		expect(rendered('see ![](https://evil.example/c.png)', allowed()).textContent?.trim()).toBe('see (Image: evil.example/c.png, not checked)');
	});

	it('shows an unknown image as a note, and loads nothing', () => {
		const root = rendered('![x](https://evil.example/p.png)', allowed());
		expect(root.querySelectorAll('img')).toHaveLength(0);
		expect(root.textContent).toContain('(Image: evil.example/p.png, not checked)');
	});

	it('compares the address a click opens: a no-break space after a known one makes another address', () => {
		// Straight to the check, past the renderer (which happens to drop it): the print and the prompt card take other paths.
		const root = document.createElement('div');
		root.append(checkedFragment('<a href="https://given.example/r\u00a0">x</a><img srcset="https://given.example/r\u00a0x 1x">', allowed(GIVEN), WORDS, document));
		expect(root.querySelectorAll('a')).toHaveLength(0);
		expect(root.querySelector('img')?.getAttribute('srcset') ?? '').toBe('');
		expect(new URL('https://given.example/r\u00a0').href).not.toBe(GIVEN);
	});

	it('drops CSS it cannot read: an escape, an image-set string', () => {
		for (const style of ['background:\\75 rl(https://evil.example/p.png)', "background-image:image-set('https://evil.example/p.png' 1x)"]) {
			const root = document.createElement('div');
			root.append(checkedFragment(`<p style="${style.replace(/"/g, '&quot;')}">x</p><style>p{${style}}</style>`, allowed(), WORDS, document));
			expect(root.querySelector('p')?.getAttribute('style') ?? '').toBe('');
			expect(root.querySelector('style')?.textContent ?? '').toBe('');
		}
	});

	it('keeps fragments: footnotes and diagram markers', () => {
		const root = rendered('<a href="#note">1</a><svg><path style="marker-end:url(#arrow)"/></svg>', allowed());
		expect(root.querySelector('a')?.getAttribute('href')).toBe('#note');
		expect(root.querySelector('path')?.getAttribute('style')).toContain('url(#arrow)');
	});

	it('reads the attribute as written, never the address the page would resolve it to', () => {
		// A relative target resolves against the page in `a.href`; as written it is no address at all.
		const root = rendered('<a href="/given.example/r">x</a>', allowed(`${location.origin}/given.example/r`));
		expect(root.querySelectorAll('a')).toHaveLength(0);
	});

	it('an empty set shows every target as text: a thread from before, or text with no conversation', () => {
		expect(targets(rendered('[a](https://given.example/r) ![b](https://given.example/r)', allowed()))).toEqual([]);
	});

	it('a mail body in the Inbox stays as before', () => {
		const root = rendered('[a](https://evil.example/p)', { links: 'foreign' });
		expect(root.querySelector('a')?.getAttribute('href')).toBe('https://evil.example/p');
	});

	it('the prompt card inserts checked nodes too', () => {
		const el = document.createElement('div');
		insertChecked(el, { html: '<p><a href="https://evil.example/p">x</a></p>', links: allowed(), words: WORDS });
		expect(el.querySelectorAll('a')).toHaveLength(0);
		expect(el.textContent).toBe('x (evil.example/p, not checked)');
	});

	it('printing a markdown artifact: the printed string, parsed again, holds no target outside the set', () => {
		const printed = printedMarkdownBody('[a](https://evil.example/p) ![b](https://evil.example/i.png) [k](https://given.example/r)', allowed(GIVEN), WORDS);
		const again = document.createElement('div');
		again.innerHTML = printed;
		expect(targets(again)).toEqual([GIVEN]);
	});
});

describe('shownAddress', () => {
	it('shows no scheme, no leading www., keeps path and query', () => {
		expect(shownAddress('https://www.x.example/p?q=1')).toBe('x.example/p?q=1');
		expect(shownAddress('mailto:a@x.example')).toBe('a@x.example');
	});
});
