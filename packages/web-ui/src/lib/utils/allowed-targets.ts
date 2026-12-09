/**
 * Links and images an answer may show: only those whose target its conversation knows (the owner
 * typed it, a search listed it, a read opened it; the engine sends the set as `allowedTargets`).
 * Every other target is shown as text, with the address and a note that it was not checked.
 *
 * This runs on the very nodes that are inserted, after every other step (marked, DOMPurify, fences,
 * highlighting, diagrams): a check on a string that is parsed again later checks something other
 * than what is shown. It is deny by default over every attribute: a target is read from the
 * attribute's own value (`getAttribute`), never from the resolved property, and a relative target
 * is never resolved against the page, so it counts as unknown. `#fragment` and `url(#…)` stay.
 */

export type LinkPolicy =
	/** Model text: only targets in `allowed` stay links. An empty set shows every target as text. */
	| { readonly links: 'checked'; readonly allowed: ReadonlySet<string> }
	/** A mail body in the Inbox (received, or sent after the owner confirmed it): as before, unchecked. */
	| { readonly links: 'foreign' };

export interface UncheckedWords {
	/** `{text} ({address}, not checked)` */
	link(text: string, address: string): string;
	/** `{address} (not checked)` */
	bare(address: string): string;
	/** `(Image: {address}, not checked)` */
	image(address: string): string;
}

/**
 * What the browser's URL parser strips from an attribute value before it reads it: leading and
 * trailing C0 controls and spaces, nothing else. Not `trim()`: that also drops no-break and other
 * Unicode spaces, which the parser keeps and percent-encodes into the address, so a check after
 * `trim()` would compare another address than the one a click opens.
 */
const parserStripped = (v: string): string => v.replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, '');

/** The exact form a target is compared in, or null for anything that is not an absolute address. */
export function targetKey(raw: string): string | null {
	const value = parserStripped(raw);
	// `https:host` without `//` is a path relative to the page for the browser, not an address there.
	if (!/^(?:https?:\/\/|mailto:)/i.test(value)) return null;
	try {
		return new URL(value).href;
	} catch {
		return null;
	}
}

/** The address as the note shows it: no scheme, no leading `www.`, nothing that could link again. */
export function shownAddress(raw: string): string {
	const value = raw.trim();
	let shown: string;
	try {
		const u = new URL(value);
		shown = u.protocol === 'mailto:' ? u.pathname : `${u.host}${u.pathname === '/' ? '' : u.pathname}${u.search}`;
	} catch {
		shown = value.replace(/^[a-z][a-z0-9+.-]*:\/*/i, '');
	}
	return shown.replace(/^www\./i, '');
}

const isFragment = (v: string): boolean => parserStripped(v).startsWith('#');

function allowedTarget(policy: Extract<LinkPolicy, { links: 'checked' }>, raw: string): boolean {
	if (isFragment(raw)) return true;
	const key = targetKey(raw);
	return key !== null && policy.allowed.has(key);
}

/** Attributes that load or navigate to an address (besides `href` on a link, handled apart). */
const ADDRESS_ATTRS = ['src', 'poster', 'background', 'action', 'formaction', 'data', 'ping', 'cite', 'href', 'xlink:href', 'lowsrc', 'dynsrc', 'longdesc', 'manifest', 'icon', 'codebase', 'archive', 'profile', 'usemap', 'itemtype'];

const CSS_URL = /url\(\s*(['"]?)(.*?)\1\s*\)|@import\s+(['"])(.*?)\3/gi;

/** CSS that can name an address in a form the pattern above does not read: an escape, a bare string in `image-set`. */
const CSS_OPAQUE = /\\|image-set\s*\(|src\s*\(/i;

function cleanCss(css: string): string {
	// Not read, so not kept: CSS with escapes or another way to load an address is dropped whole.
	if (CSS_OPAQUE.test(css)) return '';
	return css.replace(CSS_URL, (whole, _q1: string, u1: string | undefined, _q2: string, u2: string | undefined) => {
		const target = parserStripped(u1 ?? u2 ?? '');
		return target.startsWith('#') ? whole : '';
	});
}

function isLink(el: Element): boolean {
	const name = el.localName;
	return name === 'a' || name === 'area';
}

/** Applies `policy` to every element under `root`, in place. */
export function checkLinks(root: ParentNode, policy: LinkPolicy, words: UncheckedWords): void {
	if (policy.links === 'foreign') return;
	const doc = (root as Node).ownerDocument ?? (root as unknown as Document);
	for (const el of Array.from(root.querySelectorAll('*'))) {
		if (!el.isConnected && !root.contains(el)) continue;
		// A style sheet or a style attribute keeps its CSS, without any address it would load.
		if (el.localName === 'style') el.textContent = cleanCss(el.textContent ?? '');
		const style = el.getAttribute('style');
		if (style !== null) el.setAttribute('style', cleanCss(style));

		if (isLink(el)) {
			const href = el.getAttribute('href') ?? el.getAttribute('xlink:href');
			if (href !== null && !allowedTarget(policy, href)) {
				const text = (el.textContent ?? '').trim();
				const address = shownAddress(href);
				const same = text === '' || shownAddress(text).toLowerCase() === address.toLowerCase();
				el.replaceWith(doc.createTextNode(same ? words.bare(address) : words.link(text, address)));
				continue;
			}
		}
		// A form or an image button sends where its target says: shown as its text when that is not allowed.
		if (el.localName === 'form' || (el.localName === 'input' && el.getAttribute('type')?.toLowerCase() === 'image')) {
			const target = el.getAttribute('action') ?? el.getAttribute('src') ?? '';
			if (!allowedTarget(policy, target)) {
				el.replaceWith(doc.createTextNode(el.textContent ?? ''));
				continue;
			}
		}
		let removedMedia: string | null = null;
		for (const attr of Array.from(el.attributes)) {
			const name = attr.name.toLowerCase();
			if (name === 'srcset') {
				const entries = attr.value.split(',').map((e) => parserStripped(e)).filter((e) => e !== '');
				const kept = entries.filter((e) => allowedTarget(policy, e.split(/[\t\n\f\r ]+/)[0] ?? ''));
				if (kept.length === entries.length) continue;
				removedMedia ??= entries.find((e) => !kept.includes(e))?.split(/[\t\n\f\r ]+/)[0] ?? '';
				if (kept.length === 0) el.removeAttribute(attr.name);
				else el.setAttribute(attr.name, kept.join(', '));
				continue;
			}
			if (!ADDRESS_ATTRS.includes(name)) continue;
			if (isLink(el) && (name === 'href' || name === 'xlink:href')) continue;
			if (allowedTarget(policy, attr.value)) continue;
			if (name === 'src' || name === 'href' || name === 'xlink:href' || name === 'poster' || name === 'data') removedMedia ??= attr.value;
			el.removeAttribute(attr.name);
		}
		const media = ['img', 'image', 'video', 'audio', 'source', 'picture', 'object', 'embed', 'iframe', 'feimage', 'use'];
		if (removedMedia !== null && media.includes(el.localName.toLowerCase())) {
			const hasSource = el.getAttribute('src') !== null || el.getAttribute('srcset') !== null || el.getAttribute('href') !== null || el.getAttribute('xlink:href') !== null;
			if (!hasSource) {
				// The model's words for the image stay, as a link's do: its alt text before the note.
				const alt = (el.localName.toLowerCase() === 'img' ? el.getAttribute('alt') ?? '' : '').trim();
				const note = words.image(shownAddress(removedMedia));
				el.replaceWith(doc.createTextNode(alt === '' ? note : `${alt} ${note}`));
			}
		}
	}
}

/** `html` parsed once into nodes, checked with `policy`; the caller inserts exactly these nodes. */
export function checkedFragment(html: string, policy: LinkPolicy, words: UncheckedWords, doc: Document): DocumentFragment {
	const template = doc.createElement('template');
	template.innerHTML = html;
	checkLinks(template.content, policy, words);
	return template.content;
}

/** A Svelte action: the element's content is `html`, checked with `links` on the nodes it inserts. */
export function insertChecked(node: HTMLElement, params: { html: string; links: LinkPolicy; words: UncheckedWords }): { update(p: { html: string; links: LinkPolicy; words: UncheckedWords }): void } {
	const apply = (p: { html: string; links: LinkPolicy; words: UncheckedWords }): void => {
		node.replaceChildren(checkedFragment(p.html, p.links, p.words, node.ownerDocument));
	};
	apply(params);
	return { update: apply };
}
