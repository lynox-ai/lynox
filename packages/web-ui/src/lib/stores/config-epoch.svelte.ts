/**
 * A counter that goes up each time this tab saved the engine's configuration. A view that shows
 * something read from `GET /api/config` reads it again when the counter moves, so a change made on
 * a settings page shows without a reload (for example the line a read-only chat shows while its
 * model may not plan a bulk run).
 */
let epoch = $state(0);

export function configEpoch(): number {
	return epoch;
}

/** Call after a `PUT /api/config` that the engine accepted. */
export function bumpConfigEpoch(): void {
	epoch++;
}
