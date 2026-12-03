import { valueSegments } from './value-breaks.js';

/**
 * The box every value of a question stands in, in the markup of `renderPromptSegments` and in the
 * head of the engine's own confirmation (`PromptQuestionField`) alike: one shape, so a value reads
 * the same wherever a question shows it. See `renderPromptSegments` for why each class is there.
 */
export const VALUE_BOX_CLASS = 'rounded-[var(--radius-sm)] border border-text-subtle bg-bg-muted px-1 box-decoration-clone font-mono inline-block max-w-full [overflow-wrap:anywhere]';
/** A piece of a value: never wider than the box, and broken inside when longer than a line. */
export const VALUE_PIECE_CLASS = 'inline-block max-w-full break-all';

/** A run of a value: its own white space, or a run without it cut into pieces. */
export type ValueRun = { kind: 'space'; text: string } | { kind: 'pieces'; pieces: string[] };

/**
 * A value as its box shows it: white space stays between the pieces as it is, and each run without
 * white space is cut where `valueSegments` lets a URL break (after a dot or a slash, never at a
 * hyphen). Every character of the value lands in exactly one run.
 */
export function valueBoxRuns(value: string): ValueRun[] {
	return value
		.split(/(\s+)/u)
		.flatMap((run, i): ValueRun[] => (i % 2 === 1 ? [{ kind: 'space', text: run }] : run === '' ? [] : [{ kind: 'pieces', pieces: valueSegments(run, 'url') }]));
}
