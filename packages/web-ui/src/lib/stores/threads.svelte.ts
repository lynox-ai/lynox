import { getApiBase } from '../config.svelte.js';
import { addToast } from './toast.svelte.js';
import { privateToggleFailure } from './private-toggle.js';
import { containedTextKeys } from './contained-text.js';
import { t } from '../i18n.svelte.js';
import { dropPersistedThread, forgetDroppedThread } from './chat.svelte.js';
import { parseActiveRuns, type ActiveRunStatus } from '../utils/active-runs.js';

export interface Thread {
	id: string;
	title: string;
	model_tier: string;
	message_count: number;
	total_cost_usd: number;
	is_archived: number;
	is_favorite: number;
	skip_extraction: number;
	/** The chat read data through a store connection: private mode stays on, and it can only read
	 *  and explain. Absent from an engine that predates the field. */
	contained?: boolean;
	/** Set when `contained` comes only from a record that could not be read (`contained-text.ts`). */
	contained_unknown?: string;
	/** Slice B3: 1 = the agent escalated to this thread (a failed run / a watcher
	 *  finding) and the user hasn't opened it yet. Floats to the top + shows a dot. */
	is_unread: number;
	created_at: string;
	updated_at: string;
}

let threads = $state<Thread[]>([]);
let isLoading = $state(false);

/** Per-thread live-run status for the nav indicator. Only the three states the
 * nav surfaces are tracked; `done`/`error` runs are already gone from the
 * registry. `awaiting_input` is derived server-side from a pending prompt. */
export type ThreadRunStatus = ActiveRunStatus;
let runStatusByThread = $state<Record<string, ThreadRunStatus>>({});
/** For the owner: the member each thread's test question waits for (U-529). */
let testQuestionOfByThread = $state<Record<string, string>>({});

/** Live-run status for a thread, or `undefined` when the thread has no active
 * run. Drives the pulsing status dot in the thread-history nav. */
export function getRunStatus(id: string): ThreadRunStatus | undefined {
	return runStatusByThread[id];
}

/** The member a thread's question waits for, where it is a test question the owner may not answer. */
export function getTestQuestionOf(id: string): string | undefined {
	return testQuestionOfByThread[id];
}

async function pollActiveRuns(): Promise<void> {
	// Build the next map; an unreachable/erroring engine (network throw, 5xx,
	// or a 404 on an older engine) yields an EMPTY map so stale "Agent working"
	// dots clear rather than pulsing forever during an outage. The indicator
	// means "runs the engine currently reports as live" — no report → none.
	let next: Record<string, ThreadRunStatus> = {};
	let testOf: Record<string, string> = {};
	try {
		const res = await fetch(`${getApiBase()}/runs/active`);
		if (res.ok) {
			for (const run of parseActiveRuns(await res.json())) {
				next[run.threadId] = run.status;
				if (run.testQuestionOf !== undefined) testOf[run.threadId] = run.testQuestionOf;
			}
		}
	} catch {
		// Non-critical — the indicator is additive; never block the UI on it.
		next = {};
		testOf = {};
	}
	runStatusByThread = next;
	testQuestionOfByThread = testOf;
}

/** Poll GET /api/runs/active so the nav can mark threads with a live run.
 * Returns a stop function. Polling is light (one tiny JSON GET) and pauses
 * implicitly when the tab is hidden via the visibility re-poll. */
export function startActiveRunsPoll(intervalMs = 4000): () => void {
	void pollActiveRuns();
	const timer = setInterval(() => { void pollActiveRuns(); }, intervalMs);
	const onVisible = () => { if (document.visibilityState === 'visible') void pollActiveRuns(); };
	if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible);
	return () => {
		clearInterval(timer);
		if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible);
	};
}

/** Callback invoked when the active thread is removed (archived/deleted). Consumer should navigate away. */
let _onActiveThreadRemoved: ((id: string) => void) | null = null;

export function onActiveThreadRemoved(cb: (id: string) => void): void {
	_onActiveThreadRemoved = cb;
}

export async function loadThreads(): Promise<void> {
	isLoading = true;
	try {
		const res = await fetch(`${getApiBase()}/threads?limit=50`);
		if (res.ok) {
			const data = (await res.json()) as { threads: Thread[] };
			threads = data.threads.filter((t) => t.message_count > 0);
		}
	} catch {
		// Silently fail — thread list is non-critical
	} finally {
		isLoading = false;
	}
}

export async function archiveThread(id: string, activeSessionId?: string | null): Promise<void> {
	const res = await fetch(`${getApiBase()}/threads/${id}`, {
		method: 'PATCH',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ is_archived: true }),
	});
	if (!res.ok) {
		addToast(t('threads.error_archive'), 'error');
		return;
	}
	threads = threads.filter((t) => t.id !== id);
	// An archived chat keeps its way back to the chat it was opened from: restoring it brings it back.
	dropPersistedThread(id, { keepOrigin: true });
	if (activeSessionId && activeSessionId === id) _onActiveThreadRemoved?.(id);
}

export async function unarchiveThread(id: string): Promise<void> {
	const res = await fetch(`${getApiBase()}/threads/${id}`, {
		method: 'PATCH',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ is_archived: false }),
	});
	if (!res.ok) {
		addToast(t('threads.error_unarchive'), 'error');
		return;
	}
	forgetDroppedThread(id);
	await loadThreads();
}

export async function deleteThread(id: string, activeSessionId?: string | null): Promise<void> {
	const res = await fetch(`${getApiBase()}/threads/${id}`, { method: 'DELETE' });
	if (!res.ok) {
		addToast(t('threads.error_delete'), 'error');
		return;
	}
	threads = threads.filter((t) => t.id !== id);
	dropPersistedThread(id);
	if (activeSessionId && activeSessionId === id) _onActiveThreadRemoved?.(id);
}

export async function renameThread(id: string, title: string): Promise<void> {
	const prev = threads.find((t) => t.id === id)?.title;
	const thread = threads.find((t) => t.id === id);
	if (thread) thread.title = title;
	// A request that never got an answer is a failed rename too: the optimistic title is taken
	// back and the user is told, the same as for a refused one. This never rejects.
	let ok = false;
	let keyRefused = false;
	try {
		const res = await fetch(`${getApiBase()}/threads/${id}`, {
			method: 'PATCH',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ title }),
		});
		ok = res.ok;
		// A helper's title that reads as carrying a key (ux U-150): saying why stops a retry of the same.
		if (res.status === 422) keyRefused = ((await res.json().catch(() => null)) as { code?: unknown } | null)?.code === 'mandate_key_input';
	} catch { /* reported below */ }
	if (!ok) {
		if (thread && (prev !== null && prev !== undefined)) thread.title = prev;
		addToast(t(keyRefused ? 'chat.mandate_key_input_other' : 'threads.error_rename'), 'error');
	}
}

export async function toggleFavorite(id: string): Promise<void> {
	const thread = threads.find((t) => t.id === id);
	if (!thread) return;
	const newValue = thread.is_favorite ? false : true;
	// Optimistic update
	thread.is_favorite = newValue ? 1 : 0;
	const res = await fetch(`${getApiBase()}/threads/${id}`, {
		method: 'PATCH',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ is_favorite: newValue }),
	});
	if (!res.ok) {
		// Rollback
		thread.is_favorite = newValue ? 0 : 1;
		addToast(t('threads.error_favorite'), 'error');
	}
}

export async function toggleExtraction(id: string): Promise<void> {
	const thread = threads.find((t) => t.id === id);
	if (!thread) return;
	const oldValue = thread.skip_extraction;
	const newValue = oldValue ? false : true;
	// Optimistic update
	thread.skip_extraction = newValue ? 1 : 0;
	const res = await fetch(`${getApiBase()}/threads/${id}`, {
		method: 'PATCH',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ skip_extraction: newValue }),
	});
	if (!res.ok) {
		// Back to the state the server holds, which is not always the previous one.
		const failure = privateToggleFailure(oldValue === 1, await res.json().catch(() => null));
		thread.skip_extraction = failure.skip ? 1 : 0;
		if (failure.contained) {
			thread.contained = true;
			if (failure.unknown !== undefined) thread.contained_unknown = failure.unknown;
		}
		addToast(failure.contained ? containedTextKeys('error', failure.unknown ?? null).map((k) => t(k)).join(' ') : t(failure.messageKey), 'error');
	}
}

/** Auto-refresh thread list when tab regains focus (e.g. after using mobile). */
export function startVisibilityRefresh(): () => void {
	if (typeof document === 'undefined') return () => {};
	const handler = () => {
		if (document.visibilityState === 'visible') void loadThreads();
	};
	document.addEventListener('visibilitychange', handler);
	return () => document.removeEventListener('visibilitychange', handler);
}

/** Slice B3: clear the unread flag when the user opens an escalated thread.
 *  Optimistic + best-effort (the badge clearing is non-critical). */
export async function markThreadRead(id: string): Promise<void> {
	const thread = threads.find((t) => t.id === id);
	if (!thread || thread.is_unread === 0) return;
	thread.is_unread = 0;
	const res = await fetch(`${getApiBase()}/threads/${id}`, {
		method: 'PATCH',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ is_unread: false }),
	});
	if (!res.ok) thread.is_unread = 1; // rollback
}

export function getThreads() {
	return threads.toSorted((a, b) => {
		// Slice B3: agent-escalated (unread) threads float to the very top, then
		// favorites, then recency — mirrors the backend listThreads order. `?? 0`
		// guards a partially-constructed Thread (a NaN comparator silently breaks
		// toSorted's ordering).
		const au = a.is_unread ?? 0, bu = b.is_unread ?? 0;
		if (au !== bu) return bu - au;
		if (a.is_favorite !== b.is_favorite) return b.is_favorite - a.is_favorite;
		return new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime();
	});
}
export function getIsLoadingThreads() {
	return isLoading;
}
