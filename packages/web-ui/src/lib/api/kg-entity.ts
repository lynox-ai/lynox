import type { LoadFailureSink } from '../load-failed.js';

/** The relations of one knowledge-graph entity, or `null` when they could not be read, with why
 *  handed to `failed`. Never rejects. */
export async function fetchEntityRelations<R>(apiBase: string, id: string, failed?: LoadFailureSink): Promise<R[] | null> {
	try {
		const res = await fetch(`${apiBase}/kg/entities/${id}`);
		if (!res.ok) { failed?.(res.status); return null; }
		const data = (await res.json()) as { relations?: R[] };
		return Array.isArray(data.relations) ? data.relations : null;
	} catch (e) {
		failed?.(e);
		return null;
	}
}
