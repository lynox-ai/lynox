/** How many characters of the reasoning its line shows. */
export const THINKING_LINE_CHARS = 90;

const oneLine = (s: string): string => s.replace(/\s+/g, ' ').trim();

/** The start of a finished reasoning. */
export function thinkingHead(masked: string): string {
	const text = oneLine(masked.slice(0, 300));
	return text.length > THINKING_LINE_CHARS ? `${text.slice(0, THINKING_LINE_CHARS)}…` : text;
}

/**
 * The newest words of a reasoning still being written, from a word's start. A stretch without a
 * space (a long URL) is cut inside. Takes the text already masked: a cut before masking could split
 * a secret so that its rest no longer reads as one.
 */
export function thinkingTail(masked: string): string {
	const text = oneLine(masked.slice(-600));
	if (text.length <= THINKING_LINE_CHARS) return masked.length > 600 ? `…${text}` : text;
	const cut = text.slice(-THINKING_LINE_CHARS);
	if (text.at(-THINKING_LINE_CHARS - 1) === ' ') return `…${cut.trimStart()}`;
	const space = cut.indexOf(' ');
	return `…${space === -1 ? cut : cut.slice(space + 1)}`;
}
