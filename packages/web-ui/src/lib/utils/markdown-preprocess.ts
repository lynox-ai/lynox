/** A blockquote line: `>` after up to 3 spaces. Sticky: tested at a line's start offset. */
const QUOTE_LINE = / {0,3}>/y;

/**
 * Kept whole: `[text](target)` or `[text]` (`\x5B` is `[`), `<autolink>`, a bare URL. Then the
 * split point. A target may hold one level of parentheses. The repeats are capped so a long line
 * of `[` or `<` without a closer is not scanned to its end from every position. Therefore a link
 * text or an `<autolink>` over 500 characters, a target over 2000 characters and a parenthesis in
 * a target over 500 characters are no longer kept whole and may be split; a target or autolink
 * that is a bare URL stays whole through the URL alternative.
 */
const SENTENCE_SPLIT =
	/(\x5B[^\]\n]{0,500}\](?:\((?:[^()\n]|\([^()\n]{0,500}\)){0,2000}\))?|<[^>\s]{0,500}>|\b(?:https?:\/\/|www\.)\S+)|(?<!\b[a-zäöüA-ZÄÖÜ]{1,2})(?<![A-ZÄÖÜ][a-zäöü]+)([.!?])([A-ZÄÖÜ])/g;

/**
 * Pre-processing for raw markdown before marked.parse, to undo two patterns
 * that LLM streamed output regularly produces but CommonMark won't render:
 *
 * 1. Concatenated sentences from streamed tool-call gaps — period directly
 *    followed by a capital letter without a separating space. Split into
 *    paragraphs so the chat reads as intended.
 *    Skips abbreviations whose stem is ≤2 letters (z.B., d.h., U.S., …).
 *
 * 2. Heading lines the agent emits without a space ("###2. Title") or with
 *    1-3 spaces of leading indentation. Both bypass marked's heading rule
 *    and end up as `<p>###2. Title</p>` or a `<pre><code>` indented code
 *    block. We normalise them. 4+ leading spaces is a real indented code
 *    block and is left alone; 7+ hashes is a paragraph and is left alone.
 *
 * Code fences (``` … ```) are preserved verbatim. Table rows (lines with `|`)
 * are skipped to avoid breaking aligned columns.
 *
 * Quote lines (`>` after up to 3 spaces) are left exactly as they are: a quote
 * carries someone else's text, and a blank line inserted into it ends the quote,
 * so the rest would stand as lynox's own words. A link text, a link target and
 * an autolink are not split either, within the caps noted at SENTENCE_SPLIT.
 */
export function fixMarkdownPreprocessing(md: string): string {
	// Bare numeric-period replies ("4.", "42.", potentially with trailing
	// whitespace) get parsed by marked as an ordered-list start —
	// `<ol start="4"><li></li></ol>` — rendering as a giant blank list with
	// no content. Backslash-escape the period so it renders as plain prose.
	// Only applies when the entire trimmed input matches the pattern; partial
	// matches (e.g. "The answer is 4.") aren't list starts and don't need it.
	if (/^\s*\d+\.\s*$/.test(md)) {
		return md.replace(/^(\s*)(\d+)\.(\s*)$/, '$1$2\\.$3');
	}
	const parts = md.split(/(```[\s\S]*?```)/g);
	let offset = 0;
	return parts.map((part, i) => {
		const start = offset;
		offset += part.length;
		if (i % 2 !== 0) return part; // inside code block — leave alone
		let lineStart = start;
		return part.split('\n').map((line) => {
			// A part can begin mid-line (after an inline ``` span): judge the whole line.
			const realStart = md.lastIndexOf('\n', lineStart - 1) + 1;
			lineStart += line.length + 1;
			QUOTE_LINE.lastIndex = realStart;
			if (QUOTE_LINE.test(md)) return line;
			if (line.includes('|')) return line; // table row
			let fixed = line.replace(/^(#{1,6})(?=[^#\s])/, '$1 ');
			fixed = fixed.replace(/^ {1,3}(#{1,6} )/, '$1');
			// Sentence-split rule. Two skip-lookbehinds:
			//   1. `\b[a-zäöüA-ZÄÖÜ]{1,2}` — short abbreviations (z.B., d.h., U.S.)
			//   2. `[A-ZÄÖÜ][a-zäöü]+` — compound proper nouns (Nager.Date,
			//      Open.AI, React.Component) — 2026-05-25 (#55): CamelCase
			//      word-before-period is almost certainly a compound name, not
			//      a missing-space run-on. Tradeoff: "Hello.World" (lowercase
			//      sentence-end + capital sentence-start) now also stays as one
			//      token. Acceptable because run-ons typically start with
			//      lowercase or non-CamelCase capitalized words anyway.
			// The first alternative of SENTENCE_SPLIT consumes a link, a link target or an
			// autolink whole, so no split point inside one is reached (within the caps above).
			return fixed.replace(
				SENTENCE_SPLIT,
				(_m: string, keep: string | undefined, mark: string | undefined, cap: string | undefined) =>
					keep ?? `${mark ?? ''}\n\n${cap ?? ''}`,
			);
		}).join('\n');
	}).join('');
}

/**
 * Repair an odd number of code fences. When the LLM leaves a fence open,
 * naively appending a closing fence drags the entire remainder into a
 * `<pre><code>` — which renders the response as raw markdown source and
 * blows up the chat container width. We do better:
 *
 * - If the content after the unclosed fence contains markdown structure
 *   (ATX headings, table rows, bold, list markers), the opening fence was
 *   almost certainly the LLM wrapping its answer in ```markdown / ```md.
 *   Strip the opening fence and let marked render it as prose.
 * - Otherwise (looks like real code), append a closing fence so the rest
 *   doesn't fall off the parser's state.
 *
 * Counts only fences that are alone on a line (`^```\w*\s*$`), matching
 * marked's recognition rule.
 */
export function repairCodeFences(md: string): string {
	const validFence = /^```\w*\s*$/gm;
	const fences = [...md.matchAll(validFence)];
	if (fences.length % 2 === 0) return md;

	const lastOpen = fences[fences.length - 1];
	if (!lastOpen || lastOpen.index === undefined) return md + '\n```';
	const after = md.slice(lastOpen.index + lastOpen[0].length);
	if (looksLikeMarkdown(after)) {
		return md.slice(0, lastOpen.index) + after;
	}
	return md + '\n```';
}

/** Heuristic: does this string contain enough markdown structure that
 *  rendering it as prose is more useful than as a code block? */
function looksLikeMarkdown(s: string): boolean {
	let signals = 0;
	if (/^#{1,6}\s+\S/m.test(s)) signals++;          // ATX heading
	if (/^\s*\|.*\|\s*$/m.test(s)) signals++;         // table row
	if (/\*\*[^*\n]+\*\*/.test(s)) signals++;          // bold
	if (/^\s*[-*+]\s+\S/m.test(s)) signals++;          // bullet list
	if (/^\s*\d+\.\s+\S/m.test(s)) signals++;          // numbered list
	return signals >= 2;
}
