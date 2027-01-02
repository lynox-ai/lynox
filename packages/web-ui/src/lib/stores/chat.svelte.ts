import { getApiBase } from '../config.svelte.js';
import { cpSuppliesLLMKey, isHostedInstance } from '../utils/billing-tier.js';
import { parseBudgetNoteRef, type BudgetAudience, type BudgetNoteRef } from '../utils/budget-note.js';
import { estimateCost } from '../format.js';
import { t, tf, getLocale, type Locale } from '../i18n.svelte.js';
import { mergeDoneUsage, type UsageInfo } from './chat-usage.js';
import { containedReadKey, type ContainedReadKey } from '../utils/contained-read.js';
import {
	recordToolCall,
	recordToolResult,
	recordSpawn,
	applySpawnProgress,
	applyChildDone,
	SPAWN_EVENT,
	SPAWN_PROGRESS_EVENT,
	SPAWN_CHILD_DONE_EVENT,
	isChildEvent,
	type ToolCallInfo,
	type SpawnProgress,
	type SubAgentActivity,
	type ContentBlock,
} from './chat-attribution.js';
import { followUpsFromToolInput, followUpsFromToolCalls, stripFollowUpTrailer, stripFollowUpsFromHistory, type FollowUpSuggestion } from './follow-ups.js';
import { carryPlannedBulkRuns, plannedBulkRunId } from './planned-bulk-run.js';
import { markCall, trimToMark, type CallMark } from './stream-attempt.js';
import { turnEndSettlesTools, lostPromptRecheckVerdict, shouldArmRecheck } from './prompt-liveness.js';
import { projectKnowledgeWrite, performRetire, performReview, reviewRequestBody, parseReviewFailure, carryKnowledgeWrites, addKnowledgeChips, allKnowledgeWrites, queueEntriesToChips, anchorKnowledgeChips, type KnowledgeWriteChip } from './knowledge-chip.js';
import { setContext, clearContext } from './context-panel.svelte.js';
import { loadThreads, getRunStatus } from './threads.svelte.js';
import { addToast } from './toast.svelte.js';
import { blockedToastText } from './blocked-toast.js';
import { privateToggleFailure, privateToggleNoAnswer, privateToggleOutcomeUnknown } from './private-toggle.js';
import { containedPrefill } from './contained-way-out.js';
import { closedCodeOf, closedDraftAllowed, closedSentenceKey, draftOfAnswer, isConsentCard, type ClosedCode } from './closed-question.js';
import { CONSENT_DOOR_UNSAVED, CONSENT_UNRECOGNISED, isConsentKind, type ConsentKind, isConsentAction, type ConsentAction, consentTakesText, isConsentDoor, type ConsentDoor } from '../contract/prompt.js';
import { isMandateSession, isViewerKnown, loadSettingsViewer } from './settings-viewer.svelte.js';
import { suppressSessionExpiredBanner } from './session.svelte.js';
import { selectPendingPromptHead } from '../utils/pipeline-status.js';
import { selectReattachTarget, runIsAnotherMessages, transcriptHoldsKey, scheduledQuestionWaits, offlineTurnArrived, shouldRefireOfflineTurn, shouldProbeServerAfterStream, trailingTurnNote, appendNoteOnce, type ReattachTarget, type ReattachOutcome } from '../utils/active-runs.js';
import { originFromEvent, originFromPending, type PromptOrigin } from '../utils/prompt-origin.js';
import { containedTextKeys, readContainedUnknown, type ContainedUnknown } from './contained-text.js';
import { newTurnKey, collapseKeyedRetries, answeredKeys, type LiveRun } from '../utils/chat-turn-key.js';
import { isChatRunClientKey, isChatRunConflictCode, type ChatRunConflictCode } from '../contract/http.js';
import { targetKey, type LinkPolicy } from '../utils/allowed-targets.js';
import { targetSet } from './link-policy.js';
import { secretWriteRefusal } from '../utils/secret-write-refusal.js';

// Re-export the canonical UsageInfo + helpers from the pure module so existing
// `import { UsageInfo } from './chat.svelte.js'` callers keep working.
export { usageFromDoneEvent } from './chat-usage.js';
export type { UsageInfo } from './chat-usage.js';

// ---------------------------------------------------------------------------
// Follow-up suggestions
// ---------------------------------------------------------------------------

// Reading follow-up suggestions lives in ./follow-ups.ts (pure module, unit-tested).

/** Resolved once per module load — the user's tz doesn't change mid-tab. Server falls back to UTC if `''`. */
const USER_TIMEZONE: string = (() => {
	try {
		return Intl.DateTimeFormat().resolvedOptions().timeZone ?? '';
	} catch {
		return '';
	}
})();

// `UsageInfo` and `usageFromDoneEvent` live in ./chat-usage.ts (pure module,
// unit-tested) and are re-exported at the top of this file for back-compat.

/** Single profiled-API call attributed to a chat message. Populated by the
 *  api_cost stream event so the UI can render "$0.0006 (DataForSEO) — /v3/serp/…"
 *  alongside the corresponding tool_result block. */
export interface ApiCallCost {
	tool: string;
	profileId: string;
	profileName: string;
	endpoint: string;
	costUsd: number;
}

export type { ContentBlock } from './chat-attribution.js';

// The DK-UX chip type + its pure projection/resolve logic live in `knowledge-chip.ts` (a
// `.svelte` store can't be imported from a test). Re-exported so existing consumers that
// import it from the chat store keep working.
export type { KnowledgeWriteChip } from './knowledge-chip.js';

export interface ChatMessage {
	role: 'user' | 'assistant';
	content: string;
	/** The user typed or dictated this text in the composer. Only such text goes across to a new
	 *  chat from one that only reads (`containedPrefill`); a text the app composed does not.
	 *  Client-only: a chat loaded from the server carries no mark. */
	typed?: boolean;
	/** The context this turn was opened with (an approval's "change in chat", a run's "fix"): a
	 *  send of it again carries it too. Client-only: a chat loaded from the server carries none. */
	context?: RunOptions['context'];
	/** The name of the bulk target this turn was opened on, for the line over it (U-843). Client-only
	 *  and on screen only: never sent, not saved on the device (`writePersistedRoot`) and not in the
	 *  JSON export. */
	reference?: string;
	/** Set on the answer of the run that made this chat read-only; the line under it says so.
	 *  Client-only: a chat loaded from the server carries no mark. */
	containedNotice?: boolean;
	/** Set on the answer of the run that moved this contained chat to its floor tier (`done.floorNote`);
	 *  the line under it says so. A mark on the answer, not a row of its own, as `containedNotice`:
	 *  the answer stays the last message, which its follow-ups hang on. Client-only: after a reload
	 *  the server's stored note shows instead. */
	floorNote?: boolean;
	/** Whether a document in this message may show in a frame, as the answer of the engine that
	 *  delivered the message said (`frames` of the messages read or the run's `done`): `ok` yes,
	 *  `contained` and `code` no. `reload`: its stream ended without that answer. Absent: no such
	 *  answer delivered it (the device's copy, a stream still going), so no frame either. Never
	 *  saved on the device (`writePersistedRoot`): only the answer that delivered it may say so. */
	frames?: MessageFrames;
	toolCalls?: ToolCallInfo[];
	/** Ordered blocks for interleaved rendering (text ↔ tool calls) */
	blocks?: ContentBlock[];
	/** A bubble that stands in for a message still to be sent (see `pushPlaceholder`). */
	placeholder?: boolean;
	/** The workflow runs this turn started, in that order: one entry per run, not per workflow. */
	pipelines?: PipelineInfo[];
	/** Sub-agent delegations in this turn, keyed by the engine's `spawnId`.
	 *  A map, not a single object: the agent loop runs several `spawn_agent`
	 *  calls concurrently, and the old single field let the second batch
	 *  overwrite the first. */
	spawns?: Record<string, SpawnProgress>;
	/** Flat index of every delegated child in this turn, keyed by child id.
	 *  Holds each child's OWN tool calls — the main agent's stay in `toolCalls`. */
	subAgents?: Record<string, SubAgentActivity>;
	thinking?: string;
	usage?: UsageInfo;
	/** Profiled-API calls fired by this message's tool invocations. Each entry
	 *  pairs with the matching tool_call block in `blocks`/`toolCalls`. */
	apiCalls?: ApiCallCost[];
	queued?: boolean;
	/** Stable id correlating this bubble with its `messageQueue` entry. Set
	 *  while queued, kept after un-queue (cheap) so removeQueuedMessage can
	 *  always identify which queue entry a bubble belongs to. */
	queueId?: string;
	/** Message failed to send (API error, connection lost, etc.) */
	failed?: boolean;
	/** The failure above was marked on a GUESS, because neither server probe
	 *  could be reached — the usual situation when an SSE stream drops due to
	 *  the network going away. Distinct from a failure the server confirmed:
	 *  "absent from /runs/active" and "could not ask /runs/active" look the
	 *  same to the caller, and so do "the transcript says unanswered" and "the
	 *  transcript was unreachable". The auto-refire on reconnect must re-check
	 *  with the server before spending money on this one. */
	failedOffline?: boolean;
	/** The failure above happened before the server answered the request that starts the turn
	 *  (connection lost, server unreachable), so the turn may or may not have arrived. Nothing
	 *  sends it again without first asking the server whether a turn is still running. Its bubble
	 *  says "no response", as for `noResponse`: no answer came, and the turn may have arrived. */
	sendUnconfirmed?: boolean;
	/** The failure above was the instance not answering the send (a 502 or 503 without a code):
	 *  whether the turn began is not known, so the bubble says "no response" rather than "not sent". */
	noResponse?: boolean;
	/** The failure above was the user's own stop, made while the message waited (the busy poll or
	 *  the wait the server names for its key). Nothing sends it again by itself, also not on the
	 *  next `online`: only a tap does, which clears this. */
	stoppedByUser?: boolean;
	/** The key this message got once, when its bubble was made (`newTurnKey`), sent as `client_key`
	 *  with every send of it, so a send repeated after its answer was lost does not run it twice.
	 *  Never put on another message. A message loaded from the server carries the key it was sent
	 *  with, when it had one. */
	turnKey?: string;
	/** A new message held back, unsent, because a scheduled run's question waited in this chat
	 *  when it was sent, or a changeset review opened while the server was asked. Not a failure: nothing sends it by itself (not the reconnect, not an
	 *  answered question), it outlives a reload and the server's transcript, and only a tap
	 *  sends it (`sendHeldMessage`), asking the server first. */
	held?: boolean;
	/** What a held message sends when it is not its shown text (a chip's prompt). */
	heldTask?: string;
	/** The run options a held message is sent with (effort, thinking, typed, context). */
	heldOptions?: RunOptions;
	/** Follow-up suggestions, from a `suggest_follow_ups` call (`followUpsFromToolCalls`) */
	followUps?: FollowUpSuggestion[];
	/** DK-UX: durable-knowledge writes made during this turn, surfaced as inline chips
	 *  (trusted → "gemerkt · rückgängig", untrusted → keep/discard review). CLIENT-ONLY:
	 *  populated from the SSE side-channel, never persisted to the thread and never folded
	 *  back into model context (so a resume cannot re-inject the untrusted wording). */
	knowledgeWrites?: KnowledgeWriteChip[];
	/** The bulk run a `bulk_plan` call of this turn recorded, for the button that opens its page.
	 *  CLIENT-ONLY, from the SSE side-channel: the ledger's id, never the model's text. The last
	 *  recorded run wins; a refused plan records none. */
	plannedBulkRunId?: string;
	/** Set on a synthetic marker bubble inserted when the engine auto-compacts
	 *  the conversation — renders as an inline "conversation compacted" divider.
	 *  The occupancy pair is what the compaction actually DID, in tokens, and is
	 *  optional because an older engine does not send it — the divider then names
	 *  no numbers rather than inventing them. It is the honest alternative to a
	 *  progress percentage: compaction is one blocking summarizer call, so there
	 *  is no intermediate state a progress bar could be reporting. */
	compactionNote?: { previousPercent: number; occupancyBefore?: number; occupancyAfter?: number };
	/** B-full: a display-only failure note persisted for a failed turn. The
	 *  engine sends a structured code (not prose) so the UI renders a localized
	 *  banner; `detail` is a sanitized provider-error snippet. Present only on
	 *  rows the render projection flagged as notes (reload path). */
	note?: { code: string; detail?: string; approval?: { id: string; outcome: string }; budget?: BudgetNoteRef };
	/** ISO timestamp the server persisted this message at (`created_at`), carried
	 *  through the render projection so the UI can show a subtle per-message time.
	 *  Optional/undefined-safe: older persisted rows + not-yet-reconciled live
	 *  messages simply lack it. */
	createdAt?: string;
	/** @internal — tracks whether a tool call happened between text segments */
	_toolSinceText?: boolean;
	/** @internal — where the provider call now streaming began (see `stream-attempt.ts`). */
	_callStart?: CallMark;
	/** @internal — where the last call ended (`turn_end`); the next call's start once it streams. */
	_callEnd?: CallMark;
}

export type { ToolCallInfo, SpawnProgress, SubAgentActivity } from './chat-attribution.js';

export interface PipelineStepInfo {
	id: string;
	task: string;
	inputFrom?: string[];
	status: 'pending' | 'running' | 'completed' | 'failed' | 'skipped';
	/** When the running step started, on this browser's clock. */
	startedAt?: number;
	durationMs?: number;
	/** One-line summary of the step's result, the tooltip of its line. */
	summary?: string;
}

export interface PipelineInfo {
	/** Names the run, not the workflow. */
	pipelineId: string;
	name: string;
	steps: PipelineStepInfo[];
}

/** One span of a prompt, tagged with who wrote it (engine v51). */
export interface PromptSegment {
	kind: 'frame' | 'value';
	text: string;
	/** Shown on the instance only: a block the engine set in a code fence (`onBoxBlock`). The card
	 *  shows it as one code block, the fence itself unseen (`splitPromptHead`). */
	onBoxOnly?: true;
	/** Part of a sentence the engine says the folded line of the answered question must keep
	 *  (`answeredLine`). */
	shortLine?: true;
}

/**
 * Read the frame/value segments off a wire payload.
 *
 * Deliberately strict: anything malformed collapses to `undefined`, i.e. the
 * all-frame rendering that predates the split. A half-parsed segment list would
 * be worse than none — it would claim a boundary it cannot back.
 */
function parsePromptSegments(raw: unknown): PromptSegment[] | undefined {
	if (!Array.isArray(raw) || raw.length === 0) return undefined;
	const out: PromptSegment[] = [];
	for (const item of raw) {
		if (typeof item !== 'object' || item === null) return undefined;
		const kind = (item as Record<string, unknown>)['kind'];
		const text = (item as Record<string, unknown>)['text'];
		if ((kind !== 'frame' && kind !== 'value') || typeof text !== 'string') return undefined;
		const rec = item as Record<string, unknown>;
		out.push({ kind, text, ...(rec['onBoxOnly'] === true ? { onBoxOnly: true as const } : {}), ...(rec['shortLine'] === true ? { shortLine: true as const } : {}) });
	}
	return out;
}

/** A consent's own line from the prompt event, when it came with one and reads as segments. */
function promptLineOf(data: Record<string, unknown>): { line?: PromptSegment[] } {
	const line = parsePromptSegments(data['line']);
	return line !== undefined && line.length > 0 ? { line } : {};
}

export interface PermissionPrompt {
	/** Flattened text. Always present; the only form an older engine sends. */
	question: string;
	/** Frame/value split, when the engine provides it. Absent means all-frame,
	 *  which is exactly how this rendered before the split existed. */
	segments?: PromptSegment[];
	/** The engine's own line for the question once answered (a mail to few recipients), sent live
	 *  only: after a reload it is absent, and the answered line has its usual form. */
	line?: PromptSegment[];
	options?: string[];
	/** The time the question had left when this tab learned of it, in ms, from the server's
	 *  `expiresInMs` (never the full timeout): the countdown runs from here. */
	timeoutMs?: number;
	/** When this tab learned of the question (its own clock), the start of that countdown. */
	receivedAt?: number;
	/** Persistent prompt ID (for resumable prompts) */
	promptId?: string;
	/** When true, render the options as multi-select (toggle several + Send)
	 *  instead of single-click auto-send. */
	multiSelect?: boolean;
	/** The workflow step that raised this prompt, when one did. */
	origin?: PromptOrigin;
	/** One of the engine's own confirmations, by its marker: the card is drawn from this alone,
	 *  its options are that kind's keys, and its answer is one of them. */
	consent?: ConsentKind;
	/** What the card's confirming button names (a Google write); words only. */
	consentAction?: ConsentAction;
	/** The language the engine worded this confirmation in: the card draws its buttons and its
	 *  other words in it, also after a reload or a switch of the page's language. Absent (an
	 *  older engine, a question that is no confirmation): the page's language. */
	consentLanguage?: Locale;
	/** For a door question (`guard-door`): the plugin door on its shop its second yes treats like
	 *  other writes, as the engine read it. Without it the card offers no such yes. */
	consentDoor?: ConsentDoor;
}

/** Question descriptor inside a multi-question tabs prompt. Mirrors the
 * engine's TabQuestion shape. */
export interface TabsPromptQuestion {
	question: string;
	header?: string;
	options?: string[];
}

/** State for a server-sent multi-question prompt (protocol=2). Populated from
 * the SSE `prompt_tabs` event or restored via /pending-prompt on reconnect. */
export interface TabsPrompt {
	promptId: string;
	questions: TabsPromptQuestion[];
	/** Partial answers the user submitted in a previous connection, restored
	 * on reconnect. Indexed by question position; undefined entries = unanswered. */
	partialAnswers?: (string | null)[];
	timeoutMs?: number;
	receivedAt?: number;
	/** The workflow step that raised this prompt, when one did. */
	origin?: PromptOrigin;
}

interface QueuedMessage {
	id: string;
	task: string;
	files?: FileAttachment[];
	/** Per-run options (effort/thinking/context) preserved across the queue so a
	 *  context-bearing send (e.g. "Bearbeiten"/"Fixen") that lands mid-stream
	 *  still carries its `{kind,id}` preamble when it flushes. */
	runOptions?: RunOptions;
	/** The key of the message this entry sends (`ChatMessage.turnKey`), saved with the queue. */
	turnKey?: string;
}

function newQueueId(): string {
	if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
		return crypto.randomUUID();
	}
	return `q_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Local persistence model — per-thread.
 *
 * One localStorage key `lynox-chat` holds `{ sessionId, threads }` where
 * `threads[threadId]` is that thread's last-known message list. Per-thread
 * storage exists because the previous single-blob model wiped user-turns
 * any time `resumeThread` cleared `messages = []` before the server fetch
 * returned: a mid-flight SSE run hadn't yet persisted the user turn
 * server-side, and the local clear erased the only remaining copy.
 *
 * With the per-thread split:
 *   - resumeThread hydrates from local first (no flash, no loss).
 *   - server fetch is still authoritative once it returns; but if the
 *     server returned FEWER messages than local has, we treat that as
 *     "server mid-persist" and keep local — protects in-flight user turns.
 */
interface PersistedChat {
	sessionId: string | null;
	threads: Record<string, ChatMessage[]>;
	/** Per-thread pending send-queue (messages typed while a run streamed).
	 *  Persisted WITHOUT file payloads — file-bearing queued messages stay
	 *  in-memory only (base64 would blow the localStorage quota and take the
	 *  whole snapshot down with it); on reload their bubble is reconciled to
	 *  `failed` so the user re-sends rather than seeing a silently-stuck pill. */
	queues?: Record<string, { id: string; task: string; turnKey?: string; context?: RunOptions['context'] }[]>;
	/** Per-thread "deferred follow-ups" tray: the un-taken siblings of a pill the
	 *  user clicked, kept visible + clickable so a second matching suggestion
	 *  isn't lost when taking the first (2026-07-17). Plain {label,task}
	 *  JSON — persisted exactly like `queues`, no payload concern. */
	/**
	 * Retired 2026-08-08 with the deferred-follow-ups tray. Kept on the READ
	 * side of the type so an existing localStorage blob still parses; nothing
	 * writes it any more, and the entries are inert.
	 */
	deferredFollowUps?: Record<string, FollowUpSuggestion[]>;
	/** A chat opened with "Plan in a new chat" → the chat that only reads it came from, kept once
	 *  the server took the new chat's first run: the way back. On this device only. */
	origins?: Record<string, string>;
	/** Written by every client that takes a message's chips only from a `suggest_follow_ups` call
	 *  the engine made. A saved root without it is older, and the chips it kept may come from a
	 *  reply's text trailer, past the engine's filters: they are dropped on read
	 *  ({@link withoutTrailerChips}), and the thread's server copy brings the real ones back. */
	chipsFromCallOnly?: true;
}

/** A saved thread without chips, for a root written before {@link PersistedChat.chipsFromCallOnly}. */
function withoutTrailerChips(list: unknown): ChatMessage[] {
	if (!Array.isArray(list)) return [];
	return list.map((m) => (m !== null && typeof m === 'object' && 'followUps' in m ? (({ followUps: _old, ...rest }) => rest)(m as ChatMessage) : m) as ChatMessage);
}

/** The `origins` of a saved root, each a pair of ids; anything else in it is dropped. */
function readOrigins(raw: unknown): Record<string, string> | undefined {
	if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
	const out: Record<string, string> = {};
	for (const [from, to] of Object.entries(raw as Record<string, unknown>)) {
		if (from !== '' && typeof to === 'string' && to !== '' && to !== from) out[from] = to;
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

function readPersistedRoot(): PersistedChat {
	if (typeof localStorage === 'undefined') return { sessionId: null, threads: {} };
	try {
		const saved = localStorage.getItem('lynox-chat');
		if (!saved) return { sessionId: null, threads: {} };
		const raw = JSON.parse(saved) as Partial<PersistedChat> & { messages?: ChatMessage[] };
		// Migration: old single-blob format { messages, sessionId } → put
		// those messages under threads[sessionId].
		if (Array.isArray(raw.messages) && !raw.threads) {
			const sid = typeof raw.sessionId === 'string' ? raw.sessionId : null;
			return {
				sessionId: sid,
				threads: sid ? { [sid]: withoutTrailerChips(raw.messages) } : {},
			};
		}
		const origins = readOrigins(raw.origins);
		const savedThreads = raw.threads ?? {};
		const threads = raw.chipsFromCallOnly === true ? savedThreads
			: Object.fromEntries(Object.entries(savedThreads).map(([id, list]) => [id, withoutTrailerChips(list)]));
		return {
			sessionId: typeof raw.sessionId === 'string' ? raw.sessionId : null,
			threads,
			...(raw.queues ? { queues: raw.queues } : {}),
			...(origins ? { origins } : {}),
		};
	} catch { /* corrupt data */ }
	return { sessionId: null, threads: {} };
}

/** Restore a thread's pending send-queue (text-only entries — see PersistedChat.queues). An entry
 *  saved before messages had keys gets one here; nothing is sent for it. */
function loadPersistedQueue(threadId: string): QueuedMessage[] {
	return (readPersistedRoot().queues?.[threadId] ?? []).map((q) => ({
		id: q.id,
		task: q.task,
		...(q.context ? { runOptions: { context: q.context } } : {}),
		turnKey: isChatRunClientKey(q.turnKey) ? q.turnKey : newTurnKey(),
	}));
}

/** What the engine said of a message's documents, and `reload` for a stream that ended without it. */
export type MessageFrames = 'ok' | 'contained' | 'code' | 'reload';

/** The `frames` of an answer of the engine: one of its three values, else none. */
function readFrames(value: unknown): 'ok' | 'contained' | 'code' | undefined {
	return value === 'ok' || value === 'contained' || value === 'code' ? value : undefined;
}

function writePersistedRoot(root: PersistedChat): void {
	if (typeof localStorage === 'undefined') return;
	try {
		// A bulk target's name stays on screen: it is store text, and the server keeps the thread.
		const threads = Object.fromEntries(Object.entries(root.threads).map(([id, list]) => [id, Array.isArray(list) ? list.map((m) => (m !== null && typeof m === 'object' ? (({ reference: _shown, frames: _frames, ...rest }) => rest)(m) : m)) : list]));
		localStorage.setItem('lynox-chat', JSON.stringify({ ...root, threads, chipsFromCallOnly: true }));
	}
	catch { /* quota exceeded */ }
}

function loadPersistedChat(): { messages: ChatMessage[]; sessionId: string | null } {
	const root = readPersistedRoot();
	const msgs = root.sessionId ? root.threads[root.sessionId] ?? [] : [];
	return { messages: msgs, sessionId: root.sessionId };
}

/** Read messages for a specific thread; empty array if absent. */
function loadPersistedThread(threadId: string): ChatMessage[] {
	return dropEmptyUserMessages(readPersistedRoot().threads[threadId] ?? []);
}

/**
 * Drop `role: 'user'` messages whose content is empty/whitespace. These are
 * agent-synthesized tool_result replies (e.g. the user's answer to an
 * ask_user prompt) — they survive server persistence as blank user rows and
 * would otherwise render as empty user bubbles after a thread switch.
 */
function dropEmptyUserMessages(list: ChatMessage[]): ChatMessage[] {
	return list.filter(m => m.role !== 'user' || m.content.trim().length > 0);
}

/**
 * Remove a thread's persisted snapshot. Called by threads.svelte.ts on
 * archive/delete so a later resumeThread() for the same id can't
 * falsely "resurrect" stale local messages after the server already
 * forgot the thread.
 */
/** The list `resumeThread` put on screen from the thread's saved copy; while `messages` is
 *  still this list, what is shown is that local copy and nothing has replaced it (the server's
 *  transcript, a reconcile, another thread). */
let _hydratedLocal: ChatMessage[] | null = null;

/** Threads whose saved copy was dropped in this session: nothing writes them back. */
const _droppedThreads = new Set<string>();

/** Threads the server answered 410 for: deleted, so no save of what is on screen writes them
 *  back, not even the turn-start that clears `_droppedThreads`. Deleted stays deleted. */
const _deletedOnServer = new Set<string>();

/** The server said this thread is deleted: drop its saved copy and never write it again. */
function forgetDeletedThread(threadId: string): void {
	_deletedOnServer.add(threadId);
	dropPersistedThread(threadId);
}

/** A thread in use again (a turn starts in it, or it was unarchived): its saved copy may be
 *  written again. */
export function forgetDroppedThread(threadId: string): void {
	_droppedThreads.delete(threadId);
}

/** `keepOrigin`: an archived chat keeps its way back, since restoring it cannot record it again
 *  (its first run is long gone); a deleted or refused one loses it. */
export function dropPersistedThread(threadId: string, opts?: { keepOrigin?: boolean }): void {
	_droppedThreads.add(threadId);
	const root = readPersistedRoot();
	const dropOrigin = opts?.keepOrigin !== true && root.origins?.[threadId] !== undefined;
	if (threadId in root.threads || root.queues?.[threadId] || dropOrigin) {
		delete root.threads[threadId];
		if (root.queues) delete root.queues[threadId];
		if (dropOrigin && root.origins) delete root.origins[threadId];
		if (root.sessionId === threadId) root.sessionId = null;
		writePersistedRoot(root);
	}
	if (dropOrigin && sessionId === threadId) wayBackOrigin = null;
}

/** The chat that only reads which `threadId` was opened from, if this device kept it. */
function readOrigin(threadId: string | null): string | null {
	if (threadId === null) return null;
	return readPersistedRoot().origins?.[threadId] ?? null;
}

/** Keep where a chat opened with "Plan in a new chat" came from, once the server took its first
 *  run. Not for a thread this page saw dropped or deleted: nothing writes those back. */
function recordOrigin(threadId: string, originId: string): void {
	if (threadId === originId || _droppedThreads.has(threadId) || _deletedOnServer.has(threadId)) return;
	const root = readPersistedRoot();
	root.origins = { ...(root.origins ?? {}), [threadId]: originId };
	writePersistedRoot(root);
	if (sessionId === threadId) wayBackOrigin = originId;
}

let _persistTimer: ReturnType<typeof setTimeout> | null = null;

function persistChat(): void {
	if (typeof localStorage === 'undefined') return;
	// Debounce: collapse rapid writes (e.g. during streaming) into one
	if (_persistTimer) clearTimeout(_persistTimer);
	_persistTimer = setTimeout(() => {
		_persistTimer = null;
		persistChatNow();
	}, 500);
}

/** Flush pending persist immediately (e.g. on newChat or page unload). */
function persistChatNow(): void {
	if (_persistTimer) {
		clearTimeout(_persistTimer);
		_persistTimer = null;
	}
	if (typeof localStorage === 'undefined') return;
	const root = readPersistedRoot();
	// A thread the server deleted is not written back while it is still on screen. Its saved
	// copy and the pointer to it went when the 410 arrived (`dropPersistedThread`).
	if (sessionId !== null && _deletedOnServer.has(sessionId)) return;
	root.sessionId = sessionId;
	if (sessionId) {
		root.threads[sessionId] = messages;
		// Persist the pending send-queue alongside the messages so a reload
		// mid-stream doesn't strand a queued turn (2026-06-04). File-
		// bearing entries are dropped here — see PersistedChat.queues.
		const fileless = messageQueue
			.filter((q) => !q.files || q.files.length === 0)
			.map((q) => ({ id: q.id, task: q.task, ...(q.runOptions?.context ? { context: q.runOptions.context } : {}), ...(q.turnKey !== undefined ? { turnKey: q.turnKey } : {}) }));
		root.queues = root.queues ?? {};
		if (fileless.length > 0) root.queues[sessionId] = fileless;
		else if (root.queues[sessionId]) delete root.queues[sessionId];
		// Persist the deferred-follow-ups tray alongside, same per-thread shape.
	}
	writePersistedRoot(root);
}

export interface ContextBudget {
	totalTokens: number;
	maxTokens: number;
	usagePercent: number;
	// Cost-aware compaction-budget occupancy (Session._compactionUsagePercent),
	// injected by the engine alongside the honest window-fill `usagePercent`
	// above. Optional: absent on older engines / non-lazy paths. Consumers
	// use it as a COLOR signal only — never render it as a second number,
	// it can diverge from usagePercent on large-window models (#78b).
	budgetPercent?: number | undefined;
}

export interface ChangesetFileInfo {
	file: string;
	status: 'added' | 'modified';
	diff: string;
	added: number;
	removed: number;
	/** False when `diff` holds a note instead of a diff (a file too large to compare): the counts are 0
	 *  and say nothing. Absent from an engine before it: compared. */
	compared?: boolean;
}

const persisted = loadPersistedChat();
let messages = $state<ChatMessage[]>(persisted.messages);
let sessionId = $state<string | null>(persisted.sessionId);
// Deferred-follow-ups tray for the current thread (rehydrated on resume/switch).
let isStreaming = $state(false);
let streamingActivity = $state<'thinking' | 'tool' | 'writing' | 'idle'>('idle');
let streamingToolName = $state<string | null>(null);
// Sub-phase emitted by the running tool itself (currently only `api_setup`
// bootstrap with `docs_url`). When set, the activity bar prefers the
// phase label over the generic tool label so a 5–8s extraction shows
// "Reading API docs..." → "Extracting auth..." → "Finalizing draft..."
// instead of a static "Setting up API...". Cleared on tool_result and on
// the next tool_call.
let streamingToolPhase = $state<{ tool: string; phase: string } | null>(null);
// Wall-clock when the currently-running tool call began. Set on each
// tool_call event, cleared when the activity returns to writing/thinking/idle.
// Drives the elapsed-time display in the streaming indicator and sticky
// activity bar so the user can see "Crawlt Webseite... · 42s" instead of
// a static label that gives no signal during long-running tools.
let currentToolStartedAt = $state<number | null>(null);
// Wall-clock when the last SSE event (any kind) was received from the
// server during an active run. Drives the "Verbindung scheint langsam"
// hint when the gap grows beyond the server heartbeat interval.
let lastEventAt = $state<number | null>(null);
// Highest run-event `seq` (from SSE `id:` lines) applied to the current stream.
// PR-D captures it; PR-E uses it as `?since=` to resume `GET /api/runs/:runId/stream`
// after a disconnect — replay-then-tail, never re-run the task. Reset per run.
let lastAppliedSeq = 0;
let pendingPermission = $state<PermissionPrompt | null>(null);
let pendingTabsPrompt = $state<TabsPrompt | null>(null);
let pendingSecretPrompt = $state<{ name: string; prompt: string; keyType?: string; promptId?: string; origin?: PromptOrigin } | null>(null);
let secretPromptGeneration = $state(0);

/** One IMAP/SMTP endpoint as shown in the connect-mail consent step. */
export interface MailConnectServerView { host: string; port: number; secure: boolean }
/** Staged mail-account fields for a `connect_mail` prompt. The password is NOT
 *  part of this — the user enters it in the consent field and it goes straight
 *  to POST /api/mail/accounts, never through chat/SSE. */
export interface MailConnectPromptView {
	promptId?: string;
	id: string;
	displayName: string;
	address: string;
	preset: string;
	type: string;
	imap: MailConnectServerView;
	smtp: MailConnectServerView;
	appPasswordUrl?: string;
	requires2FA?: boolean;
	/** The workflow step that raised this prompt, when one did. */
	origin?: PromptOrigin;
}
let pendingMailConnect = $state<MailConnectPromptView | null>(null);
/** A question a member's test run by hand asks, as the owner sees it (U-529): who it waits for, and
 *  nothing of its words. The engine refuses the owner's answer to it, so there is no card. */
let pendingTestQuestion = $state<{ promptId: string; who: string } | null>(null);
let mailConnectGeneration = $state(0);

// Pipeline-status-v2 PromptAnchor inputs. Both reset on newChat /
// resumeThread; runStartedAt is set on `pipeline_start`; runPromptCount
// increments on each pending* null→non-null transition while a run is active.
let runStartedAt = $state<number | null>(null);
// Diagnostics TTFB: wall-clock at run dispatch, consumed once on the first
// streamed content event to compute time-to-first-token. Plain let (not $state)
// — it's read inside the SSE handler, never rendered directly.
let runStartAt: number | null = null;
let runPromptCount = $state(0);
// Tier-2: set when the resumed thread's run was `interrupted` (the engine
// restarted mid-run — no cross-restart resume). Drives a Retry banner in the
// chat view. Cleared on retry/dismiss and at the start of every resume.
let runInterrupted = $state<{ runId: string } | null>(null);
// Tier-2: true while re-attached to a live run's resumable stream after a
// reload (GET /api/runs/:runId/stream). Lets the UI distinguish a fresh send
// from a resumed view if needed; isStreaming already gates the activity bar.
let isReattached = false;
// Monotonic owner token for the shared streaming state (isStreaming/activity/
// tool indicators). Every stream producer (_executeRun + reattachRun) claims a
// fresh epoch at start; a producer only clears the shared state in its finally
// if it is STILL the owner — so an ending re-attach can't switch off the
// activity bar of a fresh send that started on the same thread meanwhile.
let streamEpoch = 0;
let chatError = $state<string | null>(null);
let chatErrorDetail = $state<string | null>(null);
let authError = $state(false);
let messageQueue = $state<QueuedMessage[]>([]);

// Auto-speak per-block signal: bumped each time the assistant closes a text
// block during a streaming turn (i.e. a tool call interrupts the text, or
// the turn ends). ChatView watches this counter, reads the matched content,
// and enqueues the playback so block-N starts speaking while block-(N+1) is
// still being written by the model.
let completedTextBlockGen = $state(0);
let completedTextBlockContent = '';
let completedTextBlockKey = '';
function emitCompletedTextBlock(content: string, key: string): void {
	const trimmed = content.trim();
	if (!trimmed) return;
	completedTextBlockContent = content;
	completedTextBlockKey = key;
	completedTextBlockGen++;
}

let sessionModel = $state<string | null>(null);
// The current thread's capability TIER (`fast`/`balanced`/`deep`) — distinct from
// `sessionModel`, which the turn_end SSE frame overwrites with the concrete
// model-id (e.g. `claude-sonnet-4-6`). Set only from the tier-bearing POST/resume/
// re-pick responses (never turn_end), so the per-thread model control (P1 §5.1b)
// always reads a real tier. null before a session exists / on a new chat.
let sessionTier = $state<string | null>(null);
// The tier the composer model picker chose for the NEXT new chat (null = let the
// server use default_tier). Sent as `model` on the session-create POST; cleared on
// newChat() so every new chat starts from default_tier (no stickiness).
let pendingModel = $state<string | null>(null);
let contextWindow = $state<number>(200_000);
let contextBudget = $state<ContextBudget | null>(null);
// Set when the engine offers a "prepare & compact" at the prepare threshold
// (~80%); cleared on compaction or when context drops. Drives the banner's
// compact affordance + a one-time agent suggestion.
let compactionOffer = $state<number | null>(null);
// Hosting tier of this instance. `null` = not yet probed; any non-null
// string = probe completed. The engine sends the canonical billing tier
// (normalized) or null on self-host, mapped to '' below; cpSuppliesLLMKey decides who brings the key.
let managedTier = $state<string | null>(null);
let managedProbePromise: Promise<void> | null = null;
/** The engine answered the tier probe: a failed probe also leaves `managedTier` at '', which is
 *  not proof of self-host. */
let managedTierAnswered = $state(false);

function probeManagedTier(): Promise<void> {
	if (managedProbePromise) return managedProbePromise;
	managedProbePromise = (async () => {
		try {
			const res = await fetch(`${getApiBase()}/secrets/status`);
			if (res.ok) {
				const data = (await res.json()) as { managed?: string | null };
				managedTier = typeof data.managed === 'string' ? data.managed : '';
				managedTierAnswered = true;
			} else {
				managedTier = '';
			}
		} catch {
			managedTier = '';
		}
	})();
	return managedProbePromise;
}

/**
 * Whose session it is, for the next step of a note on a message the spending cap blocked
 * (`budget-note.ts`): a mandate's session names the owner, a managed plan names a step only for
 * a cap the owner set, and anyone else is `self`, who gets the limits page on a self-hosted
 * instance or for an own cap. Null while the
 * tier is not known yet.
 */
export function getBudgetAudience(): BudgetAudience | null {
	// Unknown is no one here: a step that sends a mandate to a page it cannot change, or a managed
	// tenant to restart lynox, is worse than no step.
	if (!isViewerKnown() || !managedTierAnswered || managedTier === null) return null;
	if (isMandateSession()) return 'owner';
	return cpSuppliesLLMKey(managedTier) ? 'plan' : 'self';
}

/** Whether the instance is self-hosted (no billing tier); null while the engine has not said. */
export function isInstanceSelfHosted(): boolean | null {
	return !managedTierAnswered || managedTier === null ? null : !isHostedInstance(managedTier);
}

/** Ask for what {@link getBudgetAudience} needs: both answers are cached after the first. */
export function learnBudgetAudience(): void {
	void probeManagedTier();
	void loadSettingsViewer();
}

/** True iff the instance supplies the LLM credentials (managed tiers).
 *  Unknown / not-yet-probed also returns true so error copy defaults to
 *  the neutral branch (conservative: avoids showing BYOK hints to a
 *  managed user during the probe race — see feedback_managed_ui_race_default_null). */
function isInstanceSuppliedLlm(): boolean {
	if (managedTier === null) return true;
	return cpSuppliesLLMKey(managedTier);
}
let pendingChangeset = $state<ChangesetFileInfo[] | null>(null);
/** The run whose changes `pendingChangeset` shows; the review answer sends it back. */
let pendingChangesetRunId: string | null = null;
/** A rollback of the open review that stopped partway: the files it has not restored, for the
 *  card to say so until the review is decided or a later answer succeeds. Tied to the review's
 *  run, so a review of a later run never shows it. */
let rollbackStopped = $state<{ runId: string | null; files: string[] } | null>(null);
let changesetLoading = $state(false);
let skipExtraction = $state(false);
/** The open chat read data through a store connection (`contained` on the thread). */
let threadContained = $state(false);
/** The tier this contained chat runs on when Fast is chosen (`floor_tier` of the thread), or null:
 *  not contained, or the instance stops such a chat instead of raising it. */
let threadFloorTier = $state<string | null>(null);
/** The link targets answers in this thread may show as links (`allowedTargets` of its messages,
 *  then every `allowed_target` event of a run). Empty for a new chat and a thread from before. */
let allowedTargets: ReadonlySet<string> = new Set();
/** The same set as the policy `MarkdownRenderer` takes: one object per change, so a render reruns only then. */
let linkPolicy = $state.raw<LinkPolicy>({ links: 'checked', allowed: allowedTargets });
function setAllowedTargets(next: ReadonlySet<string>): void {
	allowedTargets = next;
	linkPolicy = { links: 'checked', allowed: next };
}
/** The engine refused this reader the open chat or its live run (register 1112, ux U-091): the
 *  text key the page shows instead of the history, or null. */
let threadReadRefusal = $state<ContainedReadKey | null>(null);
/** Set while `threadContained` comes only from a record the engine could not read
 *  (`contained_unknown`): the chat may never have read store data (`contained-text.ts`). */
let threadContainedUnknown = $state<ContainedUnknown | null>(null);
/** Whether the page knew the chat as contained when the current run began: only a run that
 *  began without it may put the line under its answer. Not reactive; nothing renders it. */
let containedAtRunStart = false;
/** This new chat was opened from a contained one with "Plan in a new chat": the old chat's id,
 *  sent as the context of the first run, and whether the prefill lost hidden characters. Cleared
 *  once that run is sent, and by any other chat. */
let containedOrigin = $state<{ id: string; removedHidden: boolean } | null>(null);
/** The input text for that chat, until its first run. */
let containedPrefillText = $state<string | null>(null);
/** The chat that only reads this chat was opened from, kept on this device after its first run
 *  (`PersistedChat.origins`): "Back to the shop chat" opens it. */
let wayBackOrigin = $state<string | null>(readOrigin(persisted.sessionId));
/** The fixed sentence "Back to the shop chat" left for the composer of the chat it opened, until
 *  a run is sent there or another chat opens. */
let wayBackPrefillText = $state<string | null>(null);
let retryStatus = $state<{ attempt: number; maxAttempts: number; reason?: 'retry' | 'busy' } | null>(null);
// Controller for the 409 "busy" poll loop — shared so abortRun() can cut it
// short without waiting for the 3s tick or the 6 min cap to elapse. A thread
// switch does not cut it: the loop sees `sessionId !== sid` and ends.
// Kept at module scope alongside _resumeController.
let _queuePollController: AbortController | null = null;
/** Held for the duration of the reconnect probe so a burst of `online` events
 *  cannot start two probes — and therefore two billed refires — for one turn. */
let _offlineProbeInFlight = false;
// The streamEpochs of the runs the user DELIBERATELY stopped (abortRun). Set
// SYNCHRONOUSLY, before the /abort round-trip: the server ends an aborted
// run's stream cleanly WITHOUT a done/error terminal (RunAbortedError →
// res.end(), http-api.ts), so if the stopped run's read loop unblocks
// before abortRun's await resolves, `!sawTerminal && isStreaming` alone
// would misread the deliberate stop as a transport drop — label the turn
// failed (which the online-reconnect listener then auto re-fires, the
// duplicate-run bug this store's guard tests pin). Per-run comparison: a
// new run bumps streamEpoch, so a stale stop can never suppress a later
// run's recovery.
/** Every stream the user stopped, not only the last: a turn still waiting to be sent again keeps
 *  its stop when the user then sends and stops another. One number per stop, never pruned, so no
 *  waiting turn loses its stop. Read only through `stoppedByUserStamp`. */
const _userStoppedEpochs = new Set<number>();
/** Whether the user stopped this turn: a stop stamps the stream it saw, and the turn claimed
 *  that stream. Read at every end of a turn, so a stop is kept whichever way the turn ends. */
function stoppedByUserStamp(epoch: number): boolean {
	return epoch !== -1 && _userStoppedEpochs.has(epoch);
}
/** The wait of a turn before its one retry (a rate limit, a provider error), by the stream it
 *  claimed: a stop of that turn ends the wait at once. */
const _retryWaits = new Map<number, () => void>();
/** The turns not yet ended, by the stream each claimed, with the thread each was sent in. A run
 *  attached later in the same thread claims a newer stream while an earlier send there still
 *  waits for its answer or its retry; a stop in that thread is that send's stop too. */
const _liveTurnEpochs = new Map<number, string>();
/** The busy polls' (and key waits') controllers the user's stop cut. Such a cut, or the stop stamp
 *  of the waiting turn (`stoppedByUserStamp`), marks the waiting message `stoppedByUser`: the same
 *  controller is also cut by a review, or by a new send that finds a question open, which marks
 *  nothing. A thread switch leaves the loop without cutting it. A set, not the
 *  last one: a second stop before the loop has read the first must not unmark it. */
const _userStoppedPolls = new WeakSet<AbortController>();
let isOffline = $state(typeof navigator !== 'undefined' ? !navigator.onLine : false);

/** The queued message the server last held for a review the fetch after it did not show. Held a
 *  second time in a row without a card, it is not sent again by itself (see `_runTurn`). */
let _heldWithoutCard: string | null = null;
/** The changeset fetch in flight, so a drain that starts meanwhile waits for what it says. */
let _changesetFetch: Promise<boolean> | null = null;
/** The opening of a thread a drain is due or waiting for. A second drain asked for in the same
 *  opening is the same one; one asked for after the thread was opened (again) is its own, and
 *  the earlier one drops itself. */
let _drainDue: { sid: string | null; gen: number } | null = null;

/**
 * Start the next queued turn after `delayMs`. Every automatic send from the queue goes through
 * here. When the turn would start, an open changeset review holds it, also one whose fetch is
 * still in flight, and so does a running turn. A drain asked for before the thread was left or
 * opened again is dropped.
 * A held turn stays first in the queue; an answered review starts it. One drain at a time, so
 * two that wait for the same fetch do not start two turns.
 */
function drainQueueSoon(delayMs: number): void {
	if (messageQueue.length === 0) return;
	if (_drainDue && _drainDue.sid === sessionId && _drainDue.gen === _resumeGeneration) return;
	const due = { sid: sessionId, gen: _resumeGeneration };
	_drainDue = due;
	setTimeout(() => { void drainQueueNow(due); }, delayMs);
}

async function drainQueueNow(due: { sid: string | null; gen: number }): Promise<void> {
	// The fetch never rejects (`loadChangeset` answers false instead).
	while (_changesetFetch) await _changesetFetch;
	if (_drainDue === due) _drainDue = null;
	// A new chat (newChat) leaves the opening as it is: the thread says it.
	if (sessionId !== due.sid || _resumeGeneration !== due.gen || isStreaming || messageQueue.length === 0) return;
	// The open review holds the turn, checked right before it is sent.
	if (sendBlockedByReview({ silent: true })) return;
	const next = messageQueue.shift()!;
	persistChatNow(); // queue shrank — keep the durable copy in sync
	// The entry's key goes with it, for a run that finds no bubble by its id and makes one.
	const runOptions = next.turnKey !== undefined ? { ...(next.runOptions ?? {}), turnKey: next.turnKey } : next.runOptions;
	await _executeRun(next.task, next.files, undefined, runOptions, next.id);
}

/** The key of a user message, given to it here if it has none (a message saved before messages
 *  had keys). Given once: every later send of the message reads the same key. */
function turnKeyOf(msg: ChatMessage): string {
	if (!isChatRunClientKey(msg.turnKey)) msg.turnKey = newTurnKey();
	return msg.turnKey;
}

/** Queue a failed user turn for another send. Extracted so the confirmed and
 *  the offline-verified paths below re-fire through exactly one place. */
function refireFailedTurn(msg: ChatMessage): void {
	// Runs past `sendMessage`, so it checks the open review itself. Silently: it is not the
	// user's action, and browsers fire `online` in bursts. The turn stays failed, with its
	// tap-to-retry and its `failedOffline` mark, so the next automatic re-send probes again.
	if (sendBlockedByReview({ silent: true })) return;
	msg.failed = false;
	msg.failedOffline = false;
	msg.sendUnconfirmed = false;
	msg.noResponse = false;
	msg.stoppedByUser = false;
	msg.queued = true;
	msg.queueId = newQueueId();
	messageQueue.push({ id: msg.queueId, task: msg.content, ...(msg.context ? { runOptions: { context: msg.context } } : {}), turnKey: turnKeyOf(msg) });
	chatError = null;
	// Small delay to let network stabilize. A review can open in it: the drain checks again.
	drainQueueSoon(500);
}

// Offline detection + auto-retry on reconnect
if (typeof window !== 'undefined') {
	window.addEventListener('offline', () => { isOffline = true; });
	window.addEventListener('online', () => {
		isOffline = false;
		// Auto-retry the last failed message
		const lastFailed = [...messages].reverse().find((m) => m.role === 'user' && m.failed);
		// The user stopped it while it waited: a reconnect does not take that back.
		if (lastFailed?.stoppedByUser === true) return;
		// An open review holds the next send, so nothing is probed or asked while it is open.
		// Answering it does not re-fire the turn: it waits for the next `online` or a tap.
		if (lastFailed && !isStreaming && !pendingChangeset) {
			// A turn whose start failed before the server answered may be running: ask first.
			if (lastFailed.sendUnconfirmed) {
				void askBeforeResend().then((resend) => { if (resend) refireFailedTurn(lastFailed); });
				return;
			}
			// A turn marked failed WITHOUT server confirmation gets asked about
			// first. `failedOffline` means both probes were blind, so "failed" was
			// a guess — and re-POSTing on a guess re-runs and re-bills a turn the
			// engine may well have finished while we were offline. Now that the
			// network is back the question is answerable, so answer it.
			if (lastFailed.failedOffline) {
				// Re-entrancy lock, taken SYNCHRONOUSLY. In the pre-async version the
				// interlock was `failed = false`, set on the spot — a second `online`
				// found nothing to retry. Moving the decision behind an await removed
				// that without replacing it: `failed` now stays true for the whole
				// round trip, and browsers fire `online` in bursts (a Wi-Fi↔cellular
				// handover emits several). Two events, two probes, two billed runs.
				if (_offlineProbeInFlight) return;
				_offlineProbeInFlight = true;
				// Pin the thread this decision belongs to. Every mutation below is
				// guarded on it, because `refireFailedTurn` → `_executeRun` resolves
				// the session through `ensureSession()` — i.e. the CURRENT one. Switch
				// threads while the probe is in flight and thread A's prompt is sent
				// into thread B, which no amount of later reconciling undoes.
				const probeSid = sessionId;
				void (async () => {
					try {
						let reached = false;
						let lastRole: string | undefined;
						let activeRun: boolean | undefined;
						let anotherMessagesRun = false;
						let scheduledQuestion = false;
						let transcript: unknown = null;
						if (!probeSid) return;
						try {
							const ar = await fetch(`${getApiBase()}/runs/active`);
							if (ar.ok) {
								const body: unknown = await ar.json();
								const target = selectReattachTarget(body, probeSid);
								activeRun = target !== null;
								anotherMessagesRun = runIsAnotherMessages(target, lastFailed.turnKey);
								scheduledQuestion = scheduledQuestionWaits(body, probeSid);
							}
						} catch { /* leave undefined — treated as blind, not as "no run" */ }
						try {
							const enc = encodeURIComponent(probeSid);
							const r = await fetch(`${getApiBase()}/threads/${enc}/messages`);
							if (r.ok) {
								const md = await r.json() as { messages?: Array<{ role?: string }> };
								// Parsed shape, not just status — see the same guard on the
								// drop path: a captive portal answers 200 with HTML.
								if (Array.isArray(md.messages)) {
									reached = true;
									lastRole = md.messages.at(-1)?.role;
									transcript = md;
								}
							}
						} catch { /* still blind — shouldRefireOfflineTurn declines */ }
						if (sessionId !== probeSid) return; // thread switched mid-probe
						// A scheduled run's question waits here. A transcript ending on it reads as
						// "answered", which cleared the failed message and lost it. It stays failed and marked
						// offline, is not sent past the question, and the card comes back. A message the
						// server holds after all is no longer failed, so a tap after the answer does not send
						// it a second time: the server holds one user row more than this client counts, and
						// that row carries its words (`offlineTurnArrived`). Equal words alone would not say
						// it: an earlier message with the same words is a row the client counts already. With
						// another failed message in the list the count says nothing, so it stays held.
						if (scheduledQuestion) {
							const counted = messages.filter((m) => m.role === 'user' && !m.queued && !m.failed && !m.held && m.content.trim().length > 0).length;
							const onlyFailed = messages.filter((m) => m.role === 'user' && m.failed).length === 1;
							if (onlyFailed && offlineTurnArrived(transcript, counted, lastFailed.content, lastFailed.turnKey)) {
								lastFailed.failed = false;
								lastFailed.failedOffline = false;
								chatError = null;
								await reconcileThread();
								if (sessionId !== probeSid) return;
							}
							sayQuestionWaiting(await checkPendingPrompt());
							return;
						}
						if (!shouldRefireOfflineTurn({ reached, lastRole, activeRun })) {
							// Answered, still running, or still unverifiable. Either way this
							// turn does not get sent again by itself; the failed bubble keeps
							// its tap-to-retry, which is the user's explicit decision.
							// Only CLEAR the failed state when the server actually told us
							// something — a live run or a persisted answer both mean the
							// bubble is lying. Not when the live run names another message's
							// key: it is not this message's run, and this one stays failed,
							// unless the transcript holds it by its key.
							if ((reached || activeRun === true) && (!anotherMessagesRun || transcriptHoldsKey(transcript, lastFailed.turnKey))) {
								lastFailed.failed = false;
								lastFailed.failedOffline = false;
								chatError = null;
								await reconcileThread();
							}
							return;
						}
						refireFailedTurn(lastFailed);
					} finally {
						_offlineProbeInFlight = false;
					}
				})();
				return;
			}
			// Asked first too: a message held at a scheduled run's question stays failed, and the
			// reconnect must not send it past the question the tap stopped at. When the
			// server cannot be asked yet, it is sent again as before.
			void askBeforeResend({ unreachableSends: true }).then((resend) => { if (resend) refireFailedTurn(lastFailed); });
		}
	});
	// Flush pending persist on tab close to prevent data loss
	window.addEventListener('beforeunload', () => persistChatNow());

	// On page load, check for pending prompts from a previous session
	if (sessionId && !isStreaming) {
		void checkPendingPrompt();
	}
}

/**
 * Ensure a backend session exists for the current chat. When `resumeThreadId`
 * is passed, POSTs `{ threadId }` so the engine's `sessionStore.getOrCreate`
 * loads the thread history from SQLite (resume path) rather than creating an
 * empty session. Critical for the 404-recovery path: when the engine has
 * evicted the in-memory session OR was restarted, the next /run call returns
 * 404; without the threadId, recovery would create a brand-new sessionId →
 * agent with zero history → user sees old thread in UI but agent can't see it
 * (2026-05-18 staging QA from our own production instance).
 */
export async function ensureSession(resumeThreadId?: string | null): Promise<string> {
	if (sessionId) return sessionId;
	return takeSession(await requestSession(resumeThreadId));
}

/** A session the server opened, before the chat takes it as its own. */
interface OpenedSession { readonly sessionId: string; readonly model?: string; readonly contextWindow?: number }

/** Make an opened session the one this chat sends to. */
function takeSession(opened: OpenedSession): string {
	sessionId = opened.sessionId;
	if (opened.model) { sessionModel = opened.model; sessionTier = opened.model; }
	if (opened.contextWindow) contextWindow = opened.contextWindow;
	return opened.sessionId;
}

/** Ask the server for a session (see {@link ensureSession}); writes nothing of the chat's state. */
async function requestSession(resumeThreadId?: string | null): Promise<OpenedSession> {
	// Fire the hosting-tier probe alongside session creation — by the time
	// any LLM error surfaces, the tier is known and error copy branches
	// correctly.
	void probeManagedTier();
	// `source` records provenance: a NON-null pendingModel means the
	// user actively picked → 'user'; an untouched new chat → 'default'. Resume sends
	// no source (createThread is OR IGNORE on an existing thread, so the thread keeps
	// its original provenance). ADVISORY-ONLY server-side — it gates nothing.
	const body: Record<string, unknown> = resumeThreadId
		? { threadId: resumeThreadId }
		: pendingModel
			// The composer picker's tier for this new chat. The engine clamps it to
			// max_tier at the ctor, so an over-ceiling value is safe here.
			? { model: pendingModel, source: 'user' }
			: { source: 'default' };
	const init: RequestInit = {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(body),
	};
	const res = await fetch(`${getApiBase()}/sessions`, init);
	if (res.status === 401) throw new SessionExpiredError();
	if (res.status === 410) throw new ThreadDeletedError();
	// Any other refusal (a rate limit, a server fault) opens no session: its answer carries no id,
	// and a run must never be sent to a session it does not name.
	if (!res.ok) throw new SessionStartRefusedError(res.status);
	const data = (await res.json()) as { sessionId?: unknown; model?: string; contextWindow?: number };
	if (typeof data.sessionId !== 'string' || data.sessionId === '') throw new SessionStartRefusedError(res.status);
	return {
		sessionId: data.sessionId,
		...(data.model ? { model: data.model } : {}),
		...(data.contextWindow ? { contextWindow: data.contextWindow } : {}),
	};
}

class SessionExpiredError extends Error {
	constructor() { super('session_expired'); this.name = 'SessionExpiredError'; }
}

/** The server answered the request for a session without one (a rate limit, a fault). No turn
 *  started, so nothing ran; the message is kept, failed, for the user to send again. */
class SessionStartRefusedError extends Error {
	constructor(readonly status: number) { super(`session_refused_${status}`); this.name = 'SessionStartRefusedError'; }
}

/** The user stopped a turn before it was sent again. Whether a run started is not known. */
class TurnStoppedBeforeSendError extends Error {
	constructor() { super('turn_stopped_before_send'); this.name = 'TurnStoppedBeforeSendError'; }
}

/** The conversation was deleted (410). It is not opened again, so nothing retries it. */
class ThreadDeletedError extends Error {
	constructor() { super('thread_deleted'); this.name = 'ThreadDeletedError'; }
}

/** A send that starts a turn got no headers within its bound (RUN_SEND_HEADERS_MS). The server
 *  may have the message all the same, so it ends as one without an answer, not as one not sent. */
class RunSendTimeoutError extends Error {
	constructor() { super('run_send_timeout'); this.name = 'RunSendTimeoutError'; }
}

function handleSessionExpired(assistantIdx?: number, userMsgIdx?: number): void {
	endStreaming();
	streamingActivity = 'idle';
	streamingToolName = null;
	streamingToolPhase = null;
	chatError = t('chat.error_session_expired');
	// We own the auth-failure UX here (dedicated message + auto-redirect) —
	// suppress the AppShell's orange banner so the user doesn't see two
	// stacked notices for the same 401.
	suppressSessionExpiredBanner();
	if (assistantIdx !== undefined && messages[assistantIdx] && !messages[assistantIdx]!.content) messages.splice(assistantIdx, 1);
	if (userMsgIdx !== undefined && messages[userMsgIdx]) messages[userMsgIdx]!.failed = true;
	if (typeof window !== 'undefined') {
		const next = encodeURIComponent(window.location.pathname + window.location.search);
		setTimeout(() => { window.location.href = `/login?next=${next}`; }, 1800);
	}
}

export interface FileAttachment {
	name: string;
	type: string;
	data: string; // base64
}

/** Per-run overrides passed to the engine API. */
export interface RunOptions {
	effort?: 'low' | 'medium' | 'high' | 'max';
	thinking?: 'disabled';
	/**
	 * Chat-with-context entry (Slice C, §4.6): a "💬 Bearbeiten" (kind 'workflow')
	 * / "💬 Fixen" (kind 'run') / "💬 Im Chat beantworten" (kind 'mail') button —
	 * or "💬 N im Chat" (kind 'mail-batch', carrying N selected item ids) — opens
	 * a fresh chat referencing the object(s) being worked on. The server resolves
	 * the ref into a context preamble it prepends to this first message, so the
	 * agent has the object(s) loaded without the user pasting them. Kind
	 * 'approval' is a queued mail the owner moved to chat to change it; kind 'bulk-target' is one
	 * target of a bulk run — a target without enough data, one the owner took out, or one with claims without a source — taken to chat from the run's page.
	 */
	context?:
		| { kind: 'workflow' | 'run' | 'mail' | 'approval'; id: string }
		| { kind: 'mail-batch'; ids: string[] }
		| { kind: 'bulk-target'; runId: string; seq: number };
	/** The name of the bulk target the chat is opened on, shown over the message (U-843). Client-only,
	 *  never sent: the server loads the target itself. */
	reference?: string;
	/** The text is what the user typed or dictated in the composer. Client-only, never sent:
	 *  it marks the message `typed` (see `ChatMessage.typed`). */
	typed?: boolean;
	/** The text is the composer's, and the composer was empty when the person started it: no
	 *  prefill, no retry, no follow-up chip, nothing the app put there. Only then the run carries
	 *  the text as `typed`, which the engine may count as words the owner wrote. */
	composedFromEmpty?: boolean;
	/** Client-internal: the key of the message this send repeats (`ChatMessage.turnKey`), for a
	 *  path that sends it again as a new bubble. Sent as `client_key`; a new message has none, and
	 *  gets a key of its own. */
	turnKey?: string;
}

/**
 * Whether a send must wait for the open changeset review — and if so, says so and points at
 * the review. A caller that holds the user's text asks this BEFORE clearing it: `sendMessage`
 * returns without sending in that case, and text cleared first is lost. `silent` is for a send
 * the user did not take (the queue's drain, a re-send on reconnect): it waits without a word,
 * as browsers fire `online` in bursts.
 */
export function sendBlockedByReview(opts?: { silent?: boolean }): boolean {
	if (!pendingChangeset) return false;
	if (opts?.silent === true) return true;
	addToast(t('changeset.review_pending'), 'info', 4000);
	// Scroll changeset into view if visible
	setTimeout(() => {
		document.querySelector('[data-changeset-review]')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
	}, 100);
	return true;
}

export async function sendMessage(task: string, displayText?: string | FileAttachment[], files?: FileAttachment[], runOptions?: RunOptions): Promise<void> {
	// Overload: sendMessage(task, files?) — backwards compatible
	if (Array.isArray(displayText)) {
		files = displayText;
		displayText = undefined;
	}

	// Block if changeset review is pending — user must review before next run
	if (sendBlockedByReview()) return;

	// Queue if a run is in progress
	if (isStreaming) {
		const display = displayText ?? task;
		const fileNames = files?.map((f) => f.name).join(', ');
		const id = newQueueId();
		const turnKey = runOptions?.turnKey ?? newTurnKey();
		messages.push({ role: 'user', content: fileNames ? `${display}\n📎 ${fileNames}` : display, ...(runOptions?.typed === true ? { typed: true } : {}), ...(runOptions?.context ? { context: runOptions.context } : {}), ...(runOptions?.reference !== undefined ? { reference: runOptions.reference } : {}), queued: true, queueId: id, turnKey, createdAt: new Date().toISOString() });
		messageQueue.push({ id, task, files, ...(runOptions ? { runOptions } : {}), turnKey });
		// The message a closed question's sentence asked for is sent; the sentence goes with it.
		if (chatError !== null && chatError === closedReplySentence) chatError = null;
		// Flush immediately so a reload before the next persist tick (or before
		// the run ends) can recover the queued turn instead of losing it.
		persistChatNow();
		return;
	}

	// A scheduled run's question waits in this chat: the message is held, not sent past it.
	// Asked only when the chat may be waiting, so an ordinary send starts in this same tick.
	if (mayHold(files)) {
		const sid = sessionId!;
		const held = await inHoldOrder(() => holdAtScheduledQuestion(sid, task, displayText, runOptions));
		if (held) return;
		// A review that opened while the server was asked blocks this send. The composer is
		// cleared already, so the message stays as a held bubble; a tap sends it once the
		// review is answered (`sendHeldMessage` checks the review again).
		if (sendBlockedByReview()) {
			messages.push(heldBubble(task, displayText, runOptions));
			persistChatNow();
			return;
		}
	}
	await sendNow(task, displayText, files, runOptions);
}

/** The send after any hold: behind a running turn it waits in the queue, else it starts. */
async function sendNow(task: string, displayText: string | undefined, files: FileAttachment[] | undefined, runOptions: RunOptions | undefined): Promise<void> {
	// A turn started while the server was asked: this message waits behind it.
	if (isStreaming) { await sendMessage(task, displayText, files, runOptions); return; }
	// The reason for a refused chat or run is about what came before: the reader's own message
	// starts what follows, so it goes (register 1112).
	threadReadRefusal = null;
	await _executeRun(task, files, displayText, runOptions);
}

/** Whether a new message may be held: a chat the nav's poll shows waiting for input, online,
 *  with no files. Synchronous, so a send that cannot be held is not delayed by a tick. Files are
 *  not held because a held message must outlive a reload, and the saved chat keeps no files. A
 *  question that came up since the last poll (4 s) is not seen; that message is sent as before. */
function mayHold(files: FileAttachment[] | undefined): boolean {
	if (!sessionId || (files !== undefined && files.length > 0)) return false;
	if (typeof navigator !== 'undefined' && !navigator.onLine) return false;
	return getRunStatus(sessionId) === 'awaiting_input';
}

/** The asks before a hold run one after another, so two messages sent while the server is asked
 *  keep their order, and a tap waits for a send's ask instead of being dropped. */
let _holdOrder: Promise<unknown> = Promise.resolve();
function inHoldOrder<T>(step: () => Promise<T>): Promise<T> {
	const run = _holdOrder.then(step, step);
	_holdOrder = run.catch(() => undefined);
	return run;
}

/** How long a hold waits for the server's answer; then the message is sent as before. Every ask
 *  waits behind the one before it, so one that never answers must not hold up the rest. */
const HOLD_ASK_MS = 5_000;

/** What a held message keeps of its run options: those a reload can save. A context opens a new
 *  chat first, but a failed turn opened with one, sent again by a tap, can be held: it keeps its
 *  context. `composedFromEmpty` is not kept, so a held message is never sent as words the owner
 *  typed; `typed` only marks its bubble. */
function heldOptions(runOptions: RunOptions | undefined): RunOptions | undefined {
	if (!runOptions) return undefined;
	const { effort, thinking, typed, context } = runOptions;
	const kept: RunOptions = { ...(effort ? { effort } : {}), ...(thinking ? { thinking } : {}), ...(typed === true ? { typed: true } : {}), ...(context ? { context } : {}) };
	return Object.keys(kept).length > 0 ? kept : undefined;
}

/** An unsent bubble for a message that is held: only a tap sends it. */
function heldBubble(task: string, displayText: string | undefined, runOptions: RunOptions | undefined): ChatMessage {
	const shown = displayText ?? task;
	const options = heldOptions(runOptions);
	return {
		role: 'user', content: shown, held: true,
		...(task !== shown ? { heldTask: task } : {}),
		...(options ? { heldOptions: options } : {}),
		...(options?.typed === true ? { typed: true } : {}),
		...(options?.context ? { context: options.context } : {}),
		turnKey: runOptions?.turnKey ?? newTurnKey(),
		createdAt: new Date().toISOString(),
	};
}

/**
 * Asks the server whether a scheduled run's question waits in thread `sid`, and if so holds the
 * message: an unsent bubble marked `held` (or `existing`, the held bubble a tap sends), and the
 * question's card is brought back with the sentence for it. A server that cannot be asked sends
 * as before. When the thread changed while the server was asked, the message goes into its own
 * thread's saved copy, held, whatever the answer: it is never sent into the chat now on screen.
 * Never rejects.
 */
async function holdAtScheduledQuestion(sid: string, task: string, displayText: string | undefined, runOptions: RunOptions | undefined, existing?: ChatMessage): Promise<boolean> {
	let waits: boolean | null = null;
	if (sessionId === sid && (typeof navigator === 'undefined' || navigator.onLine)) {
		try {
			const res = await fetch(`${getApiBase()}/runs/active`, { signal: AbortSignal.timeout(HOLD_ASK_MS) });
			if (res.ok) {
				const body: unknown = await res.json();
				waits = selectReattachTarget(body, sid) === null && scheduledQuestionWaits(body, sid);
			}
		} catch { /* not asked: sent as before */ }
	}
	const held: ChatMessage = existing ?? heldBubble(task, displayText, runOptions);
	if (sessionId !== sid) {
		if (!existing) holdInSavedThread(sid, held);
		return true;
	}
	if (waits !== true) return false;
	if (!existing) messages.push(held);
	persistChatNow();
	// The card is fetched outside the order: the message is held already, and the next ask need
	// not wait for it.
	void checkPendingPrompt().then((card) => { if (sessionId === sid) sayQuestionWaiting(card, true); });
	return true;
}

/** Put a held message into a thread's saved copy, for a thread no longer on screen. A thread
 *  archived or deleted meanwhile stays gone, as for a failed turn. */
function holdInSavedThread(threadId: string, msg: ChatMessage): void {
	if (_droppedThreads.has(threadId) || _deletedOnServer.has(threadId)) return;
	const root = readPersistedRoot();
	const list = root.threads[threadId] ?? [];
	list.push({ ...msg });
	root.threads[threadId] = list;
	writePersistedRoot(root);
}

/**
 * The tap on a held message. Asks the server first: while the question still waits, the message
 * stays held and the card comes back; once it is gone, the message is sent at once, without
 * asking the user again (the bubble is the check; for a chip it shows the chip's label, and the
 * chip's prompt is sent as the chip offered it) and without asking the server a
 * second time, so it is never off screen unsaved. Never rejects.
 */
export async function sendHeldMessage(msg: ChatMessage): Promise<void> {
	if (!msg.held || !sessionId) return;
	if (sendBlockedByReview()) return;
	const sid = sessionId;
	const task = msg.heldTask ?? msg.content;
	const display = msg.heldTask !== undefined ? msg.content : undefined;
	// The held bubble goes and a new one is made for the send: it carries the held message's key.
	const runOptions: RunOptions = { ...(msg.heldOptions ?? (msg.typed === true ? { typed: true } : {})), turnKey: turnKeyOf(msg) };
	const send = await inHoldOrder(async () => {
		// A second tap on the same bubble finds it sent already.
		if (!msg.held || sessionId !== sid || !messages.includes(msg)) return false;
		if (await holdAtScheduledQuestion(sid, task, display, runOptions, msg)) return false;
		// A review that opened while the server was asked holds the send, and the message stays.
		if (sendBlockedByReview()) return false;
		const i = messages.indexOf(msg);
		if (i < 0 || !msg.held) return false;
		messages.splice(i, 1);
		return true;
	});
	if (!send) return;
	await sendNow(task, display, undefined, runOptions);
}

/** The X on a held message: it goes, unsent. */
export function removeHeldMessage(msg: ChatMessage): void {
	const i = messages.indexOf(msg);
	if (i < 0 || !msg.held) return;
	messages.splice(i, 1);
	persistChatNow();
}

/** A message the server never had and a taken server transcript keeps: a held one, or one still
 *  waiting in the send-queue (a bubble whose entry is gone has been sent or dropped). */
function carriedOver(m: ChatMessage, serverKeys?: ReadonlySet<string>): boolean {
	if (m.role !== 'user') return false;
	// The server has this message by its key: it is not one the server never had.
	if (serverKeys !== undefined && m.turnKey !== undefined && serverKeys.has(m.turnKey)) return false;
	return m.held === true || (m.queued === true && m.queueId !== undefined && messageQueue.some((q) => q.id === m.queueId));
}

/** The keys of the messages a server transcript holds as arrived: a key whose last row only a
 *  failure note (or nothing) answered is not among them (`answeredKeys`), so a local copy waiting
 *  to send that message again is kept, with its queue entry. */
function keysIn(list: readonly ChatMessage[], runLive: LiveRun = false): Set<string> {
	return answeredKeys(list, (m) => m.turnKey, runLive);
}

/** Whether a transcript's `activeRun` is a run still going (running, or waiting for an answer),
 *  with the key of the message it was started for when the server names one. */
function liveRunOf(run: { status: string; clientKey?: unknown } | null | undefined): LiveRun {
	if (run?.status !== 'running' && run?.status !== 'awaiting_input') return false;
	return isChatRunClientKey(run.clientKey) ? { key: run.clientKey } : true;
}

/** How many messages of a local list the server can have: the ones {@link carryHeld} carries
 *  over are not counted when a server transcript is compared with it. `server` is that
 *  transcript, already folded (`collapseKeyedRetries`), so both sides count the same rows. */
function serverLength(list: ChatMessage[], server?: readonly ChatMessage[], runLive: LiveRun = false): number {
	const keys = server !== undefined ? keysIn(server, runLive) : undefined;
	return list.filter((m) => !carriedOver(m, keys)).length;
}

/** After a server transcript replaced the list: the messages the server never had (held, or
 *  still waiting in the send-queue) go on at its end. One the server has by its key is not
 *  carried, and its queue entry goes: it is not sent a second time. */
function carryHeld(from: ChatMessage[], to: ChatMessage[], runLive: LiveRun = false): void {
	const keys = keysIn(to, runLive);
	for (const m of from) {
		if (m.role === 'user' && m.turnKey !== undefined && keys.has(m.turnKey) && !to.includes(m)) {
			if (m.queueId !== undefined) messageQueue = messageQueue.filter((q) => q.id !== m.queueId);
			continue;
		}
		if (carriedOver(m) && !to.includes(m)) to.push(m);
	}
}

/** Whether a local message is unsent or unconfirmed (failed, queued, a chip awaiting review), so
 *  a shorter server transcript must not replace it. A message the server has by its key is not. */
function unpersistedLocal(m: ChatMessage, serverKeys: ReadonlySet<string>): boolean {
	if (m.knowledgeWrites?.some((w) => w.status === 'pending_review') === true) return true;
	if (m.turnKey !== undefined && serverKeys.has(m.turnKey)) return false;
	return m.failed === true || m.queued === true;
}

/** The run refused because no AI provider is set up (`code: 'llm_not_configured'`): the
 *  sentence for this reader, or null for any other answer. The server says whether this reader
 *  may set it up; only then does it name the provider, what is missing and the page to go to.
 *  `missing` is `['key']`, or the settings fields when the key is there; `key_not_anthropic`
 *  says a key is stored but is not an Anthropic key, so it was not sent. */
function noLlmKeyText(status: number, detail: string): string | null {
	if (status !== 400) return null;
	let body: unknown;
	try { body = JSON.parse(detail); } catch { return null; }
	if (typeof body !== 'object' || body === null) return null;
	const b = body as { code?: unknown; may_configure?: unknown; provider?: unknown; missing?: unknown; key_not_anthropic?: unknown };
	if (b.code !== 'llm_not_configured') return null;
	if (b.may_configure === false) return t('chat.error_no_llm_key_mandate');
	if (b.may_configure !== true || typeof b.provider !== 'string' || b.provider === '') return null;
	const label = t('settings.config');
	const missing = Array.isArray(b.missing) ? b.missing : ['key'];
	if (missing.includes('key') && b.key_not_anthropic === true) return tf('chat.error_llm_key_not_anthropic_owner', { provider: b.provider, label });
	if (missing.includes('key')) return tf('chat.error_no_llm_key_owner', { provider: b.provider, label });
	const names = missing.map((m) => (LLM_FIELDS.includes(m) ? t(`chat.llm_field.${String(m)}`) : null));
	if (names.length === 0 || names.length > 2 || names.includes(null)) return null;
	const fields = names.length === 1 ? names[0]! : tf('chat.llm_fields_and', { a: names[0]!, b: names[1]! });
	return tf('chat.error_no_llm_field_owner', { provider: b.provider, fields, label });
}
const LLM_FIELDS: readonly unknown[] = ['gcp_project_id', 'api_base_url', 'model_id'];

/** The server's refusal of a message or an answer that read as carrying a key in a mandate's
 *  chat (422, code `mandate_key_input`). */
/** Remove a refused message from this browser's saved copy of `threadId`: its bubble (the last one
 *  with its text, so an earlier message with the same text stays), the empty reply saved after it,
 *  and any queued entry with its text. */
function dropFromSavedThread(threadId: string, content: string, task: string): void {
	if (typeof localStorage === 'undefined') return;
	const root = readPersistedRoot();
	const saved = root.threads[threadId];
	if (saved) {
		let i = -1;
		for (let j = saved.length - 1; j >= 0; j--) if (saved[j]!.role === 'user' && saved[j]!.content === content) { i = j; break; }
		if (i >= 0) {
			const next = saved[i + 1];
			const emptyReply = next !== undefined && next.role === 'assistant' && !next.content && !next.blocks?.length && !next.toolCalls?.length;
			saved.splice(i, emptyReply ? 2 : 1);
		}
	}
	const queued = root.queues?.[threadId];
	if (queued) {
		const left = queued.filter((q) => q.task !== task);
		if (left.length > 0) root.queues![threadId] = left;
		else delete root.queues![threadId];
	}
	writePersistedRoot(root);
}

/** The server's refusal of an attached document it did not read: every reader was busy (503,
 *  code `document_busy`) or the reading passed its time or memory limit (422, `document_limit`).
 *  The answer names the file. Null for any other answer. */
function documentRefusalText(status: number, detail: string): string | null {
	let body: { code?: unknown; name?: unknown } | null;
	try { body = JSON.parse(detail) as { code?: unknown; name?: unknown } | null; } catch { return null; }
	// The banner turns `[text](url)` into a link; a file name is shown as written, never as one.
	const name = typeof body?.name === 'string' ? body.name.replace(/\]\(/g, '] (') : '';
	if (status === 503 && body?.code === 'document_busy') return tf('chat.document_busy', { name });
	if (status === 422 && body?.code === 'document_limit') return tf('chat.document_limit', { name });
	return null;
}

function isKeyInputRefusal(status: number, detail: string | null): boolean {
	if (status !== 422 || !detail) return false;
	try { return (JSON.parse(detail) as { code?: unknown } | null)?.code === 'mandate_key_input'; } catch { return false; }
}

/** The code the run stream's terminal `error` event carries when the AI service cut the reply off
 *  on every attempt (the engine's `StreamIncompleteError.CODE`). */
const STREAM_INCOMPLETE_CODE = 'stream_incomplete';
/** The code of the server's 503 for a send that reached it while it restarts. */
const INSTANCE_RESTARTING_CODE = 'instance_restarting';
/** The code of the server's 503 for a send that reached it while it restores data. */
const INSTANCE_RESTORING_CODE = 'instance_restoring';

/** The `code` of an error body, when the body is JSON and carries a string one. */
function bodyCode(detail: string): string | undefined {
	try {
		const code = (JSON.parse(detail) as { code?: unknown } | null)?.code;
		return typeof code === 'string' ? code : undefined;
	} catch { return undefined; }
}

/** The server's own code for a 503 that refused a send unrun: a restart or a data restore. Only
 *  these two, and only on a 503: any other code there, or either of them on another status, is
 *  not taken, so it cannot step in front of the checks on the text (the sign-in one first). */
function refusedUnrunCode(status: number, detail: string): string | undefined {
	if (status !== 503) return undefined;
	const code = bodyCode(detail);
	return code === INSTANCE_RESTARTING_CODE || code === INSTANCE_RESTORING_CODE ? code : undefined;
}

/** How long, and how much of, an error answer's body is read. */
const ERROR_BODY_MS = 5000;
const ERROR_BODY_CHARS = 16_384;

/** Reads the body of an error answer within {@link ERROR_BODY_MS} and up to
 *  {@link ERROR_BODY_CHARS} characters, one bound for the whole of each answer: an answer whose body never ends
 *  would otherwise hold the send in its running state. Past the time the body counts as empty and
 *  the status decides. The answer's own stream is read, not a copy, and is let go either way, so
 *  its connection is free again. Read through {@link errorBodyOf}: once per answer. */
async function readErrorBody(res: Response): Promise<string> {
	const stream = res.body;
	if (!stream) return '';
	let reader: ReadableStreamDefaultReader<Uint8Array>;
	try { reader = stream.getReader(); } catch { return ''; }
	const decoder = new TextDecoder();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const expired = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), ERROR_BODY_MS); });
	let text = '';
	try {
		while (text.length < ERROR_BODY_CHARS) {
			const next = await Promise.race([reader.read(), expired]);
			if (next === null) return '';
			if (next.done) { text += decoder.decode(); break; }
			text += decoder.decode(next.value, { stream: true });
		}
		return text.slice(0, ERROR_BODY_CHARS);
	} catch {
		return '';
	} finally {
		clearTimeout(timer);
		reader.cancel().catch(() => {});
	}
}

/** The bounded body of each error answer, read once: the checks on one answer (the review codes,
 *  the restart code, the error text) share it instead of each waiting out a body of their own. */
const errorBodies = new WeakMap<Response, Promise<string>>();
/** The reason of a `run_blocked` warning, held until the run's `done` says where it shows. */
const blockedToastDetail = new WeakMap<ChatMessage, string>();
/** Raises the toast of a blocked run held for `msg`, once. `reasonInNote`: the chat's note shows why. */
function raiseBlockedToast(msg: ChatMessage | undefined, reasonInNote: boolean): void {
	if (!msg) return;
	const detail = blockedToastDetail.get(msg);
	if (detail === undefined) return;
	blockedToastDetail.delete(msg);
	addToast(blockedToastText(detail, reasonInNote), 'info', 8000);
}
function errorBodyOf(res: Response): Promise<string> {
	let body = errorBodies.get(res);
	if (!body) {
		body = readErrorBody(res);
		errorBodies.set(res, body);
	}
	return body;
}

/** Map HTTP status + error detail to a user-friendly i18n message. `fromRun` is true only for the
 *  answer to the send itself: there a 502 or 503 means the instance did not answer. A status read
 *  out of a reply's text comes from the AI service and does not mean that. */
function mapApiError(status: number, detail: string, code?: string, fromRun = false): string {
	// A stable code from the engine decides before any text does.
	if (code === STREAM_INCOMPLETE_CODE) return t('chat.error_incomplete');
	// A send the server refused because it is restarting: the message was not run, and sending it
	// again in a moment is all there is to do.
	if (code === INSTANCE_RESTARTING_CODE) return t('chat.error_instance_restarting');
	// The same refusal while the instance restores data, which can take minutes, not a moment.
	if (code === INSTANCE_RESTORING_CODE) return t('chat.error_instance_restoring');
	const lower = detail.toLowerCase();
	if (status === 409) return t('chat.error_busy');
	if (status === 401 || lower.includes('authentication') || lower.includes('invalid_api_key') || lower.includes('invalid x-api-key')) {
		authError = true;
		return t('chat.error_auth');
	}
	// A 502 or 503 without one of the codes above, after any retry: a proxy answered for an instance
	// that did not. Whether the run began is not known, so the text says neither that it ran nor that
	// it did not, and it does not point at the settings, where there is nothing to do.
	if (fromRun && (status === 502 || status === 503)) return t('chat.error_instance_unresponsive');
	if (lower.includes('insufficient_quota') || lower.includes('billing') || lower.includes('credit'))
		return isInstanceSuppliedLlm() ? t('chat.error_llm_unavailable') : t('chat.error_insufficient_quota');
	if (lower.includes('content_policy') || lower.includes('content policy') || lower.includes('safety'))
		return t('chat.error_content_policy');
	if (lower.includes('model_not_found') || lower.includes('model not found') || lower.includes('not available'))
		return t('chat.error_model_unavailable');
	if (lower.includes('context_length') || lower.includes('too many tokens') || lower.includes('maximum context'))
		return t('chat.error_context_length');
	if (lower.includes('invalid_request') || status === 400)
		return t('chat.error_invalid_request');
	if (status === 429 || lower.includes('rate_limit'))
		return t('chat.error_rate_limit');
	if (status === 529 || lower.includes('overloaded'))
		return t('chat.error_overloaded');
	return t('chat.error_start');
}

/** True while ANY human prompt is awaiting an answer. Proof the run reached the
 *  server and is parked — used to tell a mid-run drop from a pre-run failure. */
function hasAnyPendingPrompt(): boolean {
	return pendingPermission !== null || pendingTabsPrompt !== null
		|| pendingSecretPrompt !== null || pendingMailConnect !== null;
}

/** An engine `error` with `fatal: false`: an incident the engine recovered from
 *  (an unparsable tool input it replaced and continued past), not the end of the
 *  turn. Only an explicit `false` counts; an error without the flag, as an older
 *  engine sends it, ends the run as it always did. */
function isRecoveredError(data: Record<string, unknown>): boolean {
	return data['fatal'] === false;
}

/** Clear the spinner on any tool call the stream left `running`.
 *  Used where the RUN is over (`done`, `error`) and on a `turn_end` whose stop
 *  reason really ended the turn — never on `tool_use`, where the tools have not
 *  run yet. */
function settleRunningToolCalls(msg: { toolCalls?: { status?: string }[] }): void {
	if (!msg.toolCalls) return;
	for (const tc of msg.toolCalls) {
		if (tc.status === 'running') tc.status = 'done';
	}
}

/** How long to wait before asking the server whether a prompt exists that this
 *  tab never heard about. Long enough to be invisible next to a question parked
 *  on a human, short enough that nobody stares at a dead screen. */
const LOST_PROMPT_RECHECK_MS = 12_000;
let promptRecheckTimer: ReturnType<typeof setTimeout> | null = null;
/** streamEpoch the pending timer was armed for; -1 when none is armed. */
let promptRecheckEpoch = -1;

/**
 * Ask the server for a pending prompt this tab may never have been told about.
 *
 * The `prompt` SSE event is written straight to the response socket and never
 * enters the RunBuffer — `EmittedStreamEvent` has no `prompt` member — so
 * `GET /runs/:id/stream?since=` can replay every `tool_call` and `turn_end`
 * around it but never the question itself. The server's own comment calls the
 * write "best-effort (client may not be connected)". `prompt_tabs`,
 * `secret_prompt` and `mail_connect_prompt` are written the same way and carry
 * the same defect; the recheck covers all four. Lose it once — a suspended mobile tab, a proxy that buffers, a
 * socket that died between the check and the write — and the question is
 * invisible forever while SQLite holds it `pending` for 24h.
 *
 * What made that a trap rather than a delay: the user sees no form, types into
 * the normal composer instead, and that is a NEW run — which takes over the
 * session, aborts the old one and dismisses the very prompt they were trying to
 * answer. Then it repeats. Observed on a prod thread 2026-09-06; a reload fixed
 * it, because page load is one of the three one-shot `checkPendingPrompt()`
 * callers. This makes that recovery automatic instead of something the user has
 * to guess at.
 *
 * Scheduled on `turn_end` with `stop_reason: 'tool_use'` — the one moment the
 * client knows tools are about to run, so one of them may be about to park on a
 * human. Re-arms itself while the run is alive, and stops on its own when the
 * run ends, when a newer run claims the stream (`streamEpoch`), or as soon as a
 * prompt is actually known. Cheap by construction: one local GET, and only
 * while a run is in flight with no prompt on screen.
 */
function scheduleLostPromptRecheck(): void {
	// Bail only for a timer belonging to THIS run. Comparing against null alone
	// made the recheck skip the run that needs it most: a timer left pending by
	// the previous run blocks the arm here, then dies on its own epoch check
	// WITHOUT re-arming — so the follow-up run gets no recheck at all. That is
	// exactly the sequence this fix exists for (a lost prompt makes the user
	// send again, which starts the follow-up run), so it would have failed in
	// its own reproduction.
	if (!shouldArmRecheck({ timerPending: promptRecheckTimer !== null, timerEpoch: promptRecheckEpoch, currentEpoch: streamEpoch })) return;
	cancelLostPromptRecheck();
	const epoch = streamEpoch;
	promptRecheckEpoch = epoch;
	const tick = (): void => {
		promptRecheckTimer = null;
		const verdict = lostPromptRecheckVerdict({
			epochAtSchedule: epoch,
			currentEpoch: streamEpoch,
			isStreaming,
			hasPendingPrompt: hasAnyPendingPrompt(),
		});
		if (verdict === 'stop') return;
		if (verdict === 'ask') void checkPendingPrompt();
		promptRecheckTimer = setTimeout(tick, LOST_PROMPT_RECHECK_MS);
	};
	promptRecheckTimer = setTimeout(tick, LOST_PROMPT_RECHECK_MS);
}

/** Drop any pending recheck. Called on thread switch and new chat: this is
 *  module state that outlives a thread, and unlike the `$state` fields around
 *  it, the detach-reset guard's own regex cannot see a plain `let`. */
function cancelLostPromptRecheck(): void {
	if (promptRecheckTimer !== null) clearTimeout(promptRecheckTimer);
	promptRecheckTimer = null;
	promptRecheckEpoch = -1;
}

/**
 * Recover a live `/run` whose SSE stream dropped mid-run (mobile background,
 * proxy idle, tab freeze) WITHOUT the user reloading the thread (the #83 bug:
 * the answer to an ask_user prompt looked "not sent" and the continuation only
 * appeared after a manual reload-from-history).
 *
 * If the run is still live server-side, restore any pending prompt (so the user
 * answers INTO the prompt form = a `/reply`, not a normal message that hits the
 * busy path) and re-attach to the run's resumable buffer stream via the SAME
 * tested path a manual reload uses (`reattachRun`). Returns true only when the
 * re-attach actually took over the stream.
 */
async function reattachToActiveRun(sid: string, assistantIdx: number): Promise<ReattachOutcome> {
	let target: ReattachTarget | null = null;
	try {
		const res = await fetch(`${getApiBase()}/runs/active`);
		if (!res.ok) return 'unreachable';
		target = selectReattachTarget(await res.json(), sid);
	} catch {
		return 'unreachable'; // no way to reach the registry — the caller must not
		// read this as "there is no run"; that conflation is what let a finished,
		// billed turn be marked failed and then auto re-fired on reconnect.
	}
	if (!target) return 'no-run'; // registry ANSWERED: run already finished/gone
	// Restore a prompt that survived the disconnect so the reply routes correctly.
	await checkPendingPrompt();
	// Drop an empty in-progress assistant bubble so the re-attach's own lazily
	// created bubble doesn't duplicate it.
	const a = messages[assistantIdx];
	if (a && a.role === 'assistant' && !a.content && !a.blocks?.length && !a.toolCalls?.length) {
		messages.splice(assistantIdx, 1);
	}
	// `since` = what THIS client already rendered, so no event double-renders.
	const since = lastAppliedSeq > 0 ? lastAppliedSeq : target.lastPersistedSeq;
	const epochBefore = streamEpoch;
	const gen = _resumeGeneration;
	const reattach = await reattachRun(sid, target.runId, since, gen);
	if (streamEpoch !== epochBefore) return 'took-over'; // reattachRun took over + owns teardown
	// Non-takeover: the run finished in the tiny /runs/active → /stream gap
	// (reattachRun 404'd before claiming the stream), or the stream could not be
	// reached or read and the run may still go on. We already spliced the empty
	// bubble and may have restored a now-stale prompt, so reconcile to the
	// authoritative persisted transcript instead of leaving the turn invisible
	// until a manual reload. Return true so the caller skips its own
	// (now stale-indexed) cleanup + tail.
	// Another thread opened meanwhile has its own state (the card of a question waiting there):
	// it is left as it is, and it is not this turn's to reconcile.
	if (sessionId === sid) {
		endStreaming();
		streamingActivity = 'idle';
		streamingToolName = null;
		streamingToolPhase = null;
		pendingPermission = null;
		pendingTabsPrompt = null;
		await reconcileThread();
	}
	// The stream could not be reached or its reading was refused: the run may still go on. When
	// this turn still streamed, the wait for its end that reattachRun started stopped at once; now
	// that it does not, a turn queued behind it waits for the run's end from here (a wait that
	// already runs for this run is not started twice).
	if (reattach === 'let-go') drainWhenRunEnds(target.runId, gen);
	return 'took-over';
}

/** How far a turn got before it failed: what its failure handling may touch. */
interface TurnStart {
	/** The message list the turn started in, for a failure before its message was added. */
	readonly messages: ChatMessage[];
	sid: string | null;
	/** The turn's own bubbles, by object: indices shift when a bubble before them is removed. */
	userMsg: ChatMessage | null;
	assistantMsg: ChatMessage | null;
	epoch: number;
	/** The run's stream was reached: from here the run's own handling owns the turn. */
	streaming: boolean;
	/** The key the turn's requests carry (`client_key`), once its message has one. A bubble put
	 *  back after a failure takes it: the server may hold the turn under it. */
	sentKey?: string;
}

/** Run one turn. Never rejects: a turn that cannot be started is marked failed and reported. */
async function _executeRun(task: string, files?: FileAttachment[], displayText?: string, runOptions?: RunOptions, queueId?: string): Promise<void> {
	const turn: TurnStart = { messages, sid: null, userMsg: null, assistantMsg: null, epoch: -1, streaming: false };
	try {
		await _runTurn(task, files, displayText, runOptions, queueId, turn);
	} catch (err) {
		if (turn.streaming) {
			// The stream's own handling decides what a dropped run means; this is a fault in it.
			console.error('[chat] a run failed after its stream began', err);
			return;
		}
		failTurnStart(turn, displayText ?? task, files, queueId, err instanceof ThreadDeletedError, err instanceof SessionStartRefusedError ? err.status : null, runOptions?.turnKey, runOptions?.context, err instanceof RunSendTimeoutError, runOptions?.reference);
	} finally {
		if (turn.epoch !== -1) _liveTurnEpochs.delete(turn.epoch);
	}
}

/**
 * A turn failed before the server answered the request that starts it: no connection, an
 * unreadable session answer, a request cut off. The server may or may not have the turn, so
 * the message is marked failed AND unconfirmed: it is never sent again without first asking
 * whether a turn is still running (`askBeforeResend`). A session the server refused and a thread
 * it reports deleted are answers: no run started, and the message is failed only.
 */
function failTurnStart(turn: TurnStart, display: string, files: FileAttachment[] | undefined, queueId: string | undefined, threadDeleted = false, refusedStatus: number | null = null, turnKey?: string, context?: RunOptions['context'], noAnswer = false, reference?: string): void {
	// Still the turn's thread: its own message is in the list (the list may have been rebuilt),
	// or, for a turn that failed before adding one, the list is the one it started in.
	let ownMsg = turn.userMsg && messages.includes(turn.userMsg) ? turn.userMsg : null;
	// The turn's thread reloaded meanwhile (left and come back to, or resumed in place): its list
	// holds new objects. A local copy keeps the turn's text and time, so it is found by those. A
	// list without it (the server's, or one saved before the turn) is left alone: the server's
	// copy may be the turn itself, and another turn may own the list by now.
	const inTurnThread = turn.sid !== null && sessionId === turn.sid;
	if (!ownMsg && turn.userMsg !== null && inTurnThread) {
		const sent = turn.userMsg;
		ownMsg = messages.find((m) => isSameTurn(m, sent)) ?? null;
	}
	// The turn's thread, shown from its own saved copy (resumed, not replaced by the server's
	// transcript or another list): the turn can be put back there.
	const shownFromSavedCopy = inTurnThread && turn.userMsg !== null && _hydratedLocal !== null
		&& messages === _hydratedLocal;
	const sameThread = ownMsg !== null || shownFromSavedCopy || (turn.userMsg === null && messages === turn.messages);
	// Unconfirmed only when no answer came. A refused session or a deleted thread is the server's
	// answer: no run started, so the message is not sent.
	const unconfirmed = !threadDeleted && refusedStatus === null;
	// A turn the user stopped stays stopped however it ended: nothing sends it again by itself,
	// and it is not told as an error.
	const stopped = stoppedByUserStamp(turn.epoch);
	if (sameThread) {
		let userMsg: ChatMessage | undefined = ownMsg ?? undefined;
		if (!userMsg && queueId !== undefined) userMsg = messages.find((m) => m.role === 'user' && m.queueId === queueId);
		if (!userMsg) {
			// It failed before the message was added, or the thread's saved copy predates it: add it,
			// so the user's text is not lost.
			const fileNames = files?.map((f) => f.name).join(', ');
			messages.push({ role: 'user', content: fileNames ? `${display}\n📎 ${fileNames}` : display, ...(context ? { context } : {}), ...(reference !== undefined ? { reference } : {}), turnKey: turn.sentKey ?? turnKey ?? newTurnKey(), createdAt: new Date().toISOString() });
			userMsg = messages[messages.length - 1];
		}
		if (userMsg) {
			userMsg.queued = false;
			userMsg.failed = true;
			userMsg.sendUnconfirmed = unconfirmed;
			// A send cut at its bound got no answer, and is shown as such.
			userMsg.noResponse = noAnswer;
			if (stopped) userMsg.stoppedByUser = true;
		}
		let aIdx = turn.assistantMsg ? messages.indexOf(turn.assistantMsg) : -1;
		// In a reloaded copy the empty reply is a new object too: the one right after the turn.
		if (aIdx < 0 && ownMsg) aIdx = messages.indexOf(ownMsg) + 1;
		const a = aIdx >= 0 ? messages[aIdx] : undefined;
		if (a && a.role === 'assistant' && !a.content && !a.blocks?.length && !a.toolCalls?.length) {
			messages.splice(aIdx, 1);
		}
	}
	// Only what this turn claimed: a turn that failed before claiming the stream leaves alone
	// whatever is streaming now.
	if (turn.epoch !== -1 && turn.epoch === streamEpoch) {
		endStreaming();
		streamingActivity = 'idle';
		streamingToolName = null;
		streamingToolPhase = null;
		retryStatus = null;
	}
	if (!sameThread) {
		// Deleted: its saved copy goes, rather than keep a conversation the server no longer has.
		if (threadDeleted && turn.sid !== null) { forgetDeletedThread(turn.sid); return; }
		// The user is in another thread now. Keep the turn in its own thread's saved copy, failed,
		// so going back shows it, can send it again, and is not replaced by the server's shorter
		// transcript (which never got it). Not when the turn's thread is the one on screen: what
		// is shown there is what gets saved.
		if (turn.userMsg && turn.sid !== null && !inTurnThread) markFailedInSavedThread(turn.sid, turn.userMsg, noAnswer, unconfirmed, stopped);
		return;
	}
	// Another turn is streaming in this thread by now: the screen and the queue are its.
	if (isStreaming) {
		persistChat();
		return;
	}
	// Stopped: no error to tell, and the queue waits for the user, as after the other stops before
	// a stream (the busy poll, a keyed wait).
	if (stopped && !threadDeleted) {
		persistChat();
		return;
	}
	// The thread was deleted meanwhile (another tab, another device): the server answered, and it
	// will answer the same to every turn queued behind this one, so none of them is started. The
	// message stays on screen, failed, to be copied into a new chat.
	// A session the server refused is not a lost connection. A rate limit says so; other refusals
	// get the text their status maps to (often the general one), since the body is not read.
	// A send cut at its bound is told as a 502 or 503 without a code is: the instance did not
	// answer, which says neither that the message ran nor that it did not.
	chatError = threadDeleted ? t('chat.error_thread_deleted')
		: refusedStatus !== null ? mapApiError(refusedStatus, '')
		: noAnswer ? t('chat.error_instance_unresponsive')
		: t('chat.error_connection');
	chatErrorDetail = null;
	if (threadDeleted) {
		// The turns queued behind it are failed too, not left showing a send that never comes,
		// and the thread's saved copy and queue go. What is on screen stays, to be copied.
		for (const q of messageQueue) {
			const m = messages.find((x) => x.role === 'user' && x.queueId === q.id);
			if (m) { m.queued = false; m.failed = true; }
		}
		messageQueue = [];
		if (turn.sid !== null) forgetDeletedThread(turn.sid);
		return;
	}
	persistChat();
	// The turns queued behind this one still get their go, once there is a connection to try:
	// a turn started offline returns without sending and would be dropped from the queue.
	const online = typeof navigator === 'undefined' || navigator.onLine;
	if (online) drainQueueSoon(100);
}

/** The same user turn in another copy of a thread's list: same text, sent at the same time. */
function isSameTurn(a: ChatMessage, b: ChatMessage): boolean {
	return a.role === 'user' && a.content === b.content && a.createdAt === b.createdAt;
}

/** Mark a turn failed in a thread's saved copy, adding it when the copy predates it. */
function markFailedInSavedThread(threadId: string, msg: ChatMessage, noAnswer = false, unconfirmed = true, stopped = false): void {
	// A thread archived or deleted meanwhile stays gone.
	if (_droppedThreads.has(threadId)) return;
	const root = readPersistedRoot();
	const list = root.threads[threadId] ?? [];
	let i = list.findIndex((m) => isSameTurn(m, msg));
	if (i < 0) {
		list.push({ role: 'user', content: msg.content, ...(msg.context ? { context: msg.context } : {}), ...(msg.turnKey !== undefined ? { turnKey: msg.turnKey } : {}), ...(msg.createdAt ? { createdAt: msg.createdAt } : {}) });
		i = list.length - 1;
	}
	const saved = list[i]!;
	saved.queued = false;
	saved.failed = true;
	saved.sendUnconfirmed = unconfirmed;
	// As on screen: a send cut at its bound got no answer, and is shown as such.
	saved.noResponse = noAnswer;
	if (stopped) saved.stoppedByUser = true;
	const next = list[i + 1];
	if (next && next.role === 'assistant' && !next.content && !next.blocks?.length && !next.toolCalls?.length) {
		list.splice(i + 1, 1);
	}
	root.threads[threadId] = list;
	writePersistedRoot(root);
}

let _resendProbeInFlight = false;

/**
 * Before a failed turn is sent again, ask the server whether a turn is still running in this
 * thread. If one is, it is not sent again: the user is told and the running turn's stream is
 * attached. A scheduled run's question waiting there holds it back too: the user is told and
 * the question's card is brought back. Resolves whether to send; never rejects.
 */
async function askBeforeResend(opts: { unreachableSends?: boolean; sayTurnStarted?: boolean } = {}): Promise<boolean> {
	if (_resendProbeInFlight || isStreaming) return false;
	const sid = sessionId;
	// No session yet: the failed turn never reached one, so nothing can be running.
	if (!sid) return true;
	_resendProbeInFlight = true;
	let live: ReattachTarget | null;
	let scheduledQuestion: boolean;
	try {
		const res = await fetch(`${getApiBase()}/runs/active`);
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
		const body: unknown = await res.json();
		live = selectReattachTarget(body, sid);
		scheduledQuestion = scheduledQuestionWaits(body, sid);
	} catch {
		// The reconnect's automatic re-send went ahead before it asked first, and still does when
		// the question cannot be asked, silently: right after `online` the network often is not
		// back yet, and the re-send waits for it.
		if (opts.unreachableSends === true) return sessionId === sid;
		// Not "nothing is running": the question could not be asked, so nothing is sent.
		if (sessionId === sid) addToast(t('chat.error_connection'), 'error', 6000);
		return false;
	} finally {
		_resendProbeInFlight = false;
	}
	// The thread changed meanwhile: the message belongs to a chat no longer shown, so nothing is said.
	if (sessionId !== sid) return false;
	// A turn started meanwhile: that is now the turn in charge, and the message is not sent again.
	// A tap or a Retry the user made is told why it did nothing (`sayTurnStarted`); the re-send on
	// reconnect is not the user's action, and the turn running is usually the one they just sent;
	// the failed message keeps its tap either way.
	if (isStreaming) {
		if (opts.sayTurnStarted === true) addToast(t('chat.still_running'), 'info', STILL_RUNNING_TOAST_MS);
		return false;
	}
	if (live === null && scheduledQuestion) {
		// A scheduled run's question has no stream to attach: the way on is to answer it, so
		// its card is brought back rather than a turn sent past it.
		sayQuestionWaiting(await checkPendingPrompt());
		return false;
	}
	if (live === null) return true;
	// A run that waits for the user's answer is not working: the way on is to answer it. Its card
	// comes with the attached stream, so the sentence names no card and no X; for an approval it
	// says "question", as main did, rather than fetch the card and race a second probe.
	if (live.status === 'awaiting_input') addToast(t('chat.question_waiting_plain'), 'info', QUESTION_TOAST_MS);
	else addToast(t('chat.still_running'), 'info', STILL_RUNNING_TOAST_MS);
	// The last run's checkpoint says nothing about this run's stream.
	lastAppliedSeq = 0;
	// Attaches to the running turn's stream and resolves when that turn ends; it handles its
	// own failures (an unreachable stream leaves the thread as it is).
	void reattachToActiveRun(sid, -1);
	return false;
}

/**
 * Says that a scheduled run's question holds a message back, by the card that came back.
 * A decision card (approval, deep consent) has no X to cancel it, so its sentence names none, nor
 * does another kind of card that came back (several questions, a secret, a mail connection). With
 * no card restored, nothing is said: a sentence about one could be false.
 */
function sayQuestionWaiting(card: PendingCard, held = false): void {
	const key = questionWaitingKey(card, held);
	if (key !== null) addToast(t(key), 'info', QUESTION_TOAST_MS);
}

/** The longest of these sentences runs to about 200 characters; 6 s was too short to read it. */
const QUESTION_TOAST_MS = 10_000;

/** `chat.still_running` runs to about 120 characters: 8 s, by the same measure (6 s was short). */
const STILL_RUNNING_TOAST_MS = 8_000;

/** The sentence for `card` (for a held message when `held`), or null when no card came back. */
export function questionWaitingKey(card: PendingCard, held = false): string | null {
	// A held message was never sent, so its sentence does not say "not sent again".
	const end = held ? '_held' : '';
	if (card === 'decision') return `chat.question_waiting_decision${end}`;
	if (card === 'question') return `chat.question_waiting${end}`;
	if (card === 'other') return `chat.question_waiting_plain${end}`;
	return null;
}

/** The tap on a failed message: asks first, then sends `text` again. Never rejects. */
export async function retryFailedTurn(msg: ChatMessage, text: string): Promise<void> {
	if (isStreaming) {
		addToast(t('chat.still_running'), 'info', STILL_RUNNING_TOAST_MS);
		return;
	}
	if (sendBlockedByReview()) return;
	if (!await askBeforeResend({ sayTurnStarted: true })) return;
	const shown = messages.includes(msg);
	if (!shown) {
		msg.failed = false;
		msg.sendUnconfirmed = false;
		msg.stoppedByUser = false;
		// A typed message sent again is still the user's own words. It is the same message, so it
		// goes with its key.
		await sendMessage(text, undefined, undefined, { ...(msg.typed === true ? { typed: true } : {}), ...(msg.context ? { context: msg.context } : {}), ...(msg.reference !== undefined ? { reference: msg.reference } : {}), turnKey: turnKeyOf(msg) });
		return;
	}
	// The message on screen is the one sent again, not a copy added under it: it goes out as a
	// queued turn, which the run finds by its id, as the automatic re-send does. The checks
	// sendMessage makes are made again here, after the question to the server: a review may
	// have opened meanwhile. A turn that started during the question is already said by
	// askBeforeResend; this guards the step between its answer and here.
	if (isStreaming) {
		addToast(t('chat.still_running'), 'info', STILL_RUNNING_TOAST_MS);
		return;
	}
	if (sendBlockedByReview()) return;
	threadReadRefusal = null;
	const id = newQueueId();
	msg.failed = false;
	msg.sendUnconfirmed = false;
	msg.noResponse = false;
	msg.stoppedByUser = false;
	msg.queued = true;
	msg.queueId = id;
	// A typed message sent again is still the user's own words, also if the run cannot find it
	// by its id (the list was replaced meanwhile) and adds it anew.
	await _executeRun(text, undefined, undefined, { ...(msg.typed === true ? { typed: true } : {}), ...(msg.context ? { context: msg.context } : {}), ...(msg.reference !== undefined ? { reference: msg.reference } : {}), turnKey: turnKeyOf(msg) }, id);
	// A turn that stopped before its run took the message (offline, a signed-out session) leaves
	// it queued with an id no queue holds: nothing would ever send it. It is failed again, so the
	// tap and the reconnect can.
	// A message the open review holds is in the queue again and waits there.
	if (msg.queued === true && msg.queueId === id && !messageQueue.some((q) => q.id === id)) {
		msg.queued = false;
		msg.failed = true;
	}
}

/** Drop the empty answer bubble a turn put right after its message. */
function dropEmptyAnswerAfter(list: ChatMessage[], i: number): void {
	const next = list[i + 1];
	if (next && next.role === 'assistant' && !next.content && !(next.toolCalls && next.toolCalls.length > 0) && !(next.blocks && next.blocks.length > 0)) list.splice(i + 1, 1);
}

/**
 * The open review held a message after its thread was left or opened again: the message waits
 * in that thread, so it is back, waiting, when the thread is shown. Opened again, that is the list
 * on screen; left, it is the thread's saved copy (or, with none yet, the list the turn started
 * in), which a waiting message keeps over the server's transcript when the thread opens. A copy
 * from before the message gets it added, as {@link markFailedInSavedThread} does. A message still
 * in its thread's queue waits already. A message with files cannot wait in the saved copy (its
 * queue keeps text only) and is marked failed there: a tap sends its text again, without the
 * files, and failed says something went wrong. Held would promise the message as shown.
 */
function requeueHeldInThread(sid: string, turn: TurnStart, task: string, files: FileAttachment[] | undefined): void {
	const msg = turn.userMsg;
	if (!msg || _deletedOnServer.has(sid) || _droppedThreads.has(sid)) return;
	const withFiles = files !== undefined && files.length > 0;
	const place = (list: ChatMessage[]): number => {
		const i = list.findIndex((m) => isSameTurn(m, msg));
		if (i >= 0) return i;
		list.push({ role: 'user', content: msg.content, ...(msg.context ? { context: msg.context } : {}), ...(msg.turnKey !== undefined ? { turnKey: msg.turnKey } : {}), ...(msg.createdAt ? { createdAt: msg.createdAt } : {}) });
		return list.length - 1;
	};
	if (sessionId === sid) {
		const i = place(messages);
		const shown = messages[i]!;
		dropEmptyAnswerAfter(messages, i);
		if (!(shown.queued === true && shown.queueId !== undefined && messageQueue.some((q) => q.id === shown.queueId))) {
			const id = newQueueId();
			shown.queueId = id;
			shown.queued = true;
			shown.failed = false;
			messageQueue.unshift({ id, task, ...(withFiles ? { files } : {}), ...(shown.context ? { runOptions: { context: shown.context } } : {}), turnKey: turnKeyOf(shown) });
		}
		persistChatNow();
		// The card of the review that holds it, as `holdForReview` fetches it.
		void fetchChangeset();
		return;
	}
	const root = readPersistedRoot();
	// The debounced save writes the thread on screen only, so a thread left mid-turn may have no
	// saved copy yet: the list the turn started in is that thread's.
	const list = root.threads[sid] ?? (JSON.parse(JSON.stringify(turn.messages)) as ChatMessage[]);
	root.threads[sid] = list;
	const i = place(list);
	const saved = list[i]!;
	dropEmptyAnswerAfter(list, i);
	const savedQueue = root.queues?.[sid] ?? [];
	const waitsAlready = saved.queued === true && saved.queueId !== undefined && savedQueue.some((q) => q.id === saved.queueId);
	if (!waitsAlready && withFiles) {
		saved.queued = false;
		saved.failed = true;
	} else if (!waitsAlready) {
		const id = newQueueId();
		saved.queueId = id;
		saved.queued = true;
		saved.failed = false;
		root.queues = { ...(root.queues ?? {}), [sid]: [{ id, task, ...(saved.context ? { context: saved.context } : {}), turnKey: turnKeyOf(saved) }, ...savedQueue] };
	}
	writePersistedRoot(root);
}

/** How often a message whose key is still being prepared or could not be checked is sent again,
 *  at most; then it is failed, for a tap. */
const TURN_KEY_MAX_WAITS = 30;

/** How long one send of a turn waits for the headers of its answer. The answer's body (the run's
 *  stream) has its own handling. */
export const RUN_SEND_HEADERS_MS = 60_000;

/** The same bound for a send that carries files: their upload is part of the wait. */
export const RUN_SEND_HEADERS_FILES_MS = 300_000;

/** The longest wait a rate limit's Retry-After gets before the one send again. */
export const RUN_RETRY_AFTER_MAX_MS = 30_000;

/** The wait a rate limit's Retry-After (seconds) names: 5 s when it names none a number can be
 *  read from, never less than nothing, and never more than RUN_RETRY_AFTER_MAX_MS. */
export function retryAfterWaitMs(header: string | null): number {
	const seconds = Number.parseInt(header ?? '', 10);
	if (!Number.isFinite(seconds) || seconds < 0) return 5_000;
	return Math.min(seconds * 1000, RUN_RETRY_AFTER_MAX_MS);
}

/** The wait before such a send, as the server names it (`retryAfterMs`), within sane bounds. */
function turnKeyWaitMs(retryAfterMs: number | undefined): number {
	if (retryAfterMs === undefined || !Number.isFinite(retryAfterMs)) return 1000;
	return Math.min(Math.max(retryAfterMs, 250), 10_000);
}

/** The form of a run's stream id: the engine makes it with `randomUUID()`. */
const STREAM_RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The answer of `/run` to this message's key (`ChatRunConflictBody`): `turn_in_progress`,
 *  `turn_already_ran` or `turn_stopped` on a 409, `turn_unknown` on a 503; null for any other
 *  answer. Reads the body once, through {@link errorBodyOf}. */
async function turnKeyAnswerIn(res: Response): Promise<{ code: ChatRunConflictCode; runId?: string; retryAfterMs?: number } | null> {
	if (res.status !== 409 && res.status !== 503) return null;
	let body: unknown;
	try { body = JSON.parse(await errorBodyOf(res)); } catch { return null; }
	if (typeof body !== 'object' || body === null) return null;
	const { code, runId, retryAfterMs } = body as { code?: unknown; runId?: unknown; retryAfterMs?: unknown };
	if (!isChatRunConflictCode(code)) return null;
	const keyed = res.status === 409 ? code === 'turn_in_progress' || code === 'turn_already_ran' || code === 'turn_stopped' : code === 'turn_unknown';
	if (!keyed) return null;
	return {
		code,
		// Only an id of the form the engine gives a run's stream (a UUID) is attached to; any other
		// is read as no id, and the same request goes again after the wait.
		...(typeof runId === 'string' && STREAM_RUN_ID.test(runId) ? { runId } : {}),
		...(typeof retryAfterMs === 'number' ? { retryAfterMs } : {}),
	};
}

/** Whether a refused `/run` says the open review holds the message (`code: 'review_pending'`).
 *  Reads the body once, through {@link errorBodyOf}, so the later checks on the same answer get it too. */
async function reviewPendingIn(res: Response): Promise<boolean> {
	return bodyCode(await errorBodyOf(res)) === 'review_pending';
}

/** Whether a refused `/run` says another person's open review in this conversation keeps the
 *  run from starting (`code: 'review_pending_owner'`): the sender cannot answer it, so waiting
 *  would never end. Reads the body as {@link reviewPendingIn} does. */
async function ownerReviewPendingIn(res: Response): Promise<boolean> {
	return bodyCode(await errorBodyOf(res)) === 'review_pending_owner';
}

async function _runTurn(task: string, files: FileAttachment[] | undefined, displayText: string | undefined, runOptions: RunOptions | undefined, queueId: string | undefined, turn: TurnStart): Promise<void> {
	// The opening of the thread this turn started in: a hold below acts on its list only.
	const turnGen = _resumeGeneration;
	chatError = null;
	retryStatus = null;

	// Offline check
	if (typeof navigator !== 'undefined' && !navigator.onLine) {
		chatError = t('chat.error_offline');
		return;
	}

	let retried = false;
	let sid: string;
	try {
		sid = await ensureSession();
	} catch (err) {
		if (err instanceof SessionExpiredError) {
			handleSessionExpired();
			return;
		}
		throw err;
	}
	turn.sid = sid;
	// A turn starts in this thread, so it is in use again, even if this page saw it dropped.
	forgetDroppedThread(sid);

	// Find and un-queue if this message was already added as queued.
	// Prefer id-based lookup when the run originated from messageQueue;
	// fall back to display-prefix match for the legacy direct-send path.
	let userMsgIdx: number;
	const display = displayText ?? task;
	const queuedIdx = queueId !== undefined
		? messages.findIndex((m) => m.role === 'user' && m.queued && m.queueId === queueId)
		// A bubble with another message's key is that message, whatever its words: never taken.
		: messages.findIndex((m) => m.role === 'user' && m.queued && m.content.startsWith(display.slice(0, 50)) && (m.turnKey === undefined || m.turnKey === runOptions?.turnKey));
	if (queuedIdx !== -1) {
		messages[queuedIdx]!.queued = false;
		messages[queuedIdx]!.failed = false;
		messages[queuedIdx]!.noResponse = false;
		messages[queuedIdx]!.stoppedByUser = false;
		// A bubble saved before messages had keys takes the one its queue entry got on loading.
		if (!isChatRunClientKey(messages[queuedIdx]!.turnKey) && runOptions?.turnKey !== undefined) messages[queuedIdx]!.turnKey = runOptions.turnKey;
		userMsgIdx = queuedIdx;
	} else {
		const fileNames = files?.map((f) => f.name).join(', ');
		// A message sent again as a new bubble keeps its key; a new message gets its own.
		messages.push({ role: 'user', content: fileNames ? `${display}\n📎 ${fileNames}` : display, ...(runOptions?.typed === true ? { typed: true } : {}), ...(runOptions?.context ? { context: runOptions.context } : {}), ...(runOptions?.reference !== undefined ? { reference: runOptions.reference } : {}), turnKey: runOptions?.turnKey ?? newTurnKey(), createdAt: new Date().toISOString() });
		userMsgIdx = messages.length - 1;
	}
	turn.userMsg = messages[userMsgIdx] ?? null;
	// Read once: every send of this turn below (the 404 recovery, the waits, the busy poll) carries it.
	const turnKey = turn.userMsg ? turnKeyOf(turn.userMsg) : (runOptions?.turnKey ?? newTurnKey());
	turn.sentKey = turnKey;
	/** This turn's message in the open list: the same object while the opening it started in is
	 *  shown, else the message with its key in the list opened again, as long as no newer turn or
	 *  re-attach owns the streaming state (a tap on that copy starts a turn with the same key).
	 *  Never found by its index, which a removal or a list loaded anew moves to another message. */
	const ownUserMsg = (): ChatMessage | undefined => {
		if (_resumeGeneration === turnGen) return turn.userMsg && messages.includes(turn.userMsg) ? turn.userMsg : undefined;
		if (streamEpoch !== epoch) return undefined;
		return messages.find((m) => m.role === 'user' && m.turnKey === turnKey);
	};

	const assistantIdx = messages.length;
	messages.push({ role: 'assistant', content: '', toolCalls: [] });
	turn.assistantMsg = messages[assistantIdx] ?? null;
	/** Where the run's events write: its own bubble, found as the object, so a message removed
	 *  before it does not move the writes onto another one. When the object is not in the list
	 *  (the thread opened again, or the bubble dropped), the place it was given at the start, as
	 *  before: a bubble-less run would also drop the events that show its question. */
	const ownBubbleIdx = (): number => {
		if (messages[assistantIdx] === turn.assistantMsg) return assistantIdx;
		const byObject = turn.assistantMsg ? messages.indexOf(turn.assistantMsg) : -1;
		return byObject !== -1 ? byObject : assistantIdx;
	};

	// Claim ownership of the shared streaming state so an in-flight re-attach
	// that ends mid-send can't switch off this run's activity indicators.
	streamEpoch++;
	const epoch = streamEpoch;
	turn.epoch = epoch;
	_liveTurnEpochs.set(epoch, sid);
	isStreaming = true;
	containedAtRunStart = threadContained;
	// Seed liveness markers so a stale value from the previous run can't
	// flash "Verbindung scheint langsam" for the first ~20s of this run.
	lastEventAt = Date.now();
	runStartAt = Date.now(); // diagnostics TTFB anchor (consumed on first delta)
	currentToolStartedAt = null;

	// shows_changeset_review: this client fetches and shows the run's changes for review
	// afterwards (`changeset_ready` → fetchChangeset), so the run may skip the checks before
	// a file write. A client that does not show the review leaves it out.
	// `client_key`: the message's key, so a send repeated after its answer was lost is not run again.
	// `follow_ups_after_done`: the server sends the follow-up chips after `done`, and this
	// client frees the input on `done` and keeps reading for them (`drainLateFollowUps`).
	const payload: Record<string, unknown> = { task, protocol: 2, shows_changeset_review: true, client_key: turnKey, follow_ups_after_done: true };
	if (files && files.length > 0) {
		payload['files'] = files;
	}
	if (runOptions?.effort) payload['effort'] = runOptions.effort;
	if (runOptions?.thinking) payload['thinking'] = runOptions.thinking;
	// Only a message the person wrote from an empty composer says what was typed; everything else
	// (a prefill, a retry, a chip, a view's own message) sends none.
	if (runOptions?.composedFromEmpty === true && runOptions.typed === true) payload['typed'] = task;
	if (runOptions?.context) payload['context'] = runOptions.context;
	// The first run of a chat opened with "Plan in a new chat" carries where it came from: the
	// engine turns that into a fixed sentence pointing at a bulk run, and reads nothing by it.
	// Kept until the server takes the run: a first send that fails goes again with it. The
	// prefill is spent once sent, so a later navigation does not put it back beside the failed
	// turn's retry.
	else if (containedOrigin) {
		payload['context'] = { kind: 'contained-origin', id: containedOrigin.id };
		containedPrefillText = null;
	}
	// A run sent in a chat "Back to the shop chat" opened spends its sentence, as any prefill.
	wayBackPrefillText = null;
	// User's local IANA timezone — server threads it into the per-turn
	// `[Now: …]` marker so scheduled times render in user wallclock, not UTC.
	if (USER_TIMEZONE) payload['tz'] = USER_TIMEZONE;
	// The page's language: the run's questions to the person reading it are put in it.
	payload['page_language'] = getLocale();

	// The sends made here (the first, and the one again after a lost session, a rate limit or a
	// provider error) each end when the headers of their answer do not come in RUN_SEND_HEADERS_MS,
	// or RUN_SEND_HEADERS_FILES_MS when they carry files, whose upload is part of the wait. Such a
	// send then fails as one without an answer (RunSendTimeoutError). The bound applies to the wait
	// for the headers.
	const headersMs = files !== undefined && files.length > 0 ? RUN_SEND_HEADERS_FILES_MS : RUN_SEND_HEADERS_MS;
	/** The status of the last answer to a send of this turn, null before the first. */
	let lastStatus: number | null = null;
	const sendRun = async (): Promise<Response> => {
		// A stop the user gave since the turn began ends it here: nothing is sent again. After a
		// rate limit the server said that no run started, so the turn ends as refused; after a
		// provider error it may have run, so it ends unconfirmed. Either way it is marked stopped,
		// and nothing sends it again by itself.
		if (stoppedByUserStamp(epoch)) {
			throw lastStatus === 429 ? new SessionStartRefusedError(429) : new TurnStoppedBeforeSendError();
		}
		const own = new AbortController();
		// run-group-starter: the bound on one send's wait for the headers of its answer.
		const timer = setTimeout(() => own.abort(), headersMs);
		try {
			const answer = await fetch(`${getApiBase()}/sessions/${sid}/run`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(payload),
				signal: own.signal,
			});
			lastStatus = answer.status;
			return answer;
		} catch (err) {
			if (own.signal.aborted) throw new RunSendTimeoutError();
			throw err;
		} finally {
			clearTimeout(timer);
		}
	};
	/** The same message sent again while it waits: after its key's wait, and in the busy poll. Bound
	 *  like the sends above: no headers in `headersMs` and it fails as one without an answer
	 *  (RunSendTimeoutError). `stop` is the wait's own controller: a cut of it, before the headers or
	 *  while the answer is read, cuts this send too. Both callers read `stop` in their own catch
	 *  before this error, so a stop ends the turn as stopped. */
	const sendAgain = async (stop: AbortSignal): Promise<Response> => {
		const own = new AbortController();
		if (stop.aborted) own.abort();
		else stop.addEventListener('abort', () => own.abort(), { once: true });
		// run-group-starter: the bound on one send's wait for the headers of its answer.
		const timer = setTimeout(() => own.abort(), headersMs);
		try {
			return await fetch(`${getApiBase()}/sessions/${sid}/run`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(payload),
				signal: own.signal,
			});
		} catch (err) {
			if (own.signal.aborted) throw new RunSendTimeoutError();
			throw err;
		} finally {
			clearTimeout(timer);
		}
	};

	/** The wait before the turn's one retry. A stop of this turn ends it at once; the send after
	 *  it then ends the turn as stopped. */
	const retryWait = (ms: number): Promise<void> => new Promise<void>((resolve) => {
		if (stoppedByUserStamp(epoch)) { resolve(); return; }
		const done = (): void => {
			clearTimeout(timer);
			if (_retryWaits.get(epoch) === done) _retryWaits.delete(epoch);
			resolve();
		};
		// run-group-starter: the wait before a turn's one retry; a stop of the turn ends it early.
		const timer = setTimeout(done, ms);
		_retryWaits.set(epoch, done);
	});

	let res = await sendRun();

	// Session record missing (e.g. after container restart, eviction) —
	// recreate via the resume path and retry. Without `resumeThreadId`, the
	// backend would mint a fresh empty session and the agent would see zero
	// history despite the UI showing all prior messages (2026-05-18 staging
	// QA: F-404-Recovery from our own prod instance). Distinct from 401 which is a
	// cookie-level auth failure handled below.
	// The session is opened again for the turn's own thread, also when the user has left it: the
	// request is how a deleted thread is learned of (410), and its saved copy then goes. What it
	// opens becomes the chat's only while that thread is still the open one: a new chat or another
	// thread opened meanwhile keeps its own session, and the turn ends there as one not run. A
	// stop the user gave meanwhile ends it too: nothing is sent again.
	if (res.status === 404) {
		const previousThreadId = sid;
		const threadLeft = (): boolean => sessionId !== previousThreadId || _resumeGeneration !== turnGen;
		// Both end the turn through failTurnStart, which keeps a stop the user gave meanwhile.
		if (stoppedByUserStamp(epoch)) throw new SessionStartRefusedError(404);
		let opened: OpenedSession;
		try {
			opened = await requestSession(previousThreadId);
		} catch (err) {
			if (err instanceof SessionExpiredError) {
				// The positions name this turn's bubbles only in the list it started in.
				if (threadLeft()) handleSessionExpired();
				else handleSessionExpired(assistantIdx, userMsgIdx);
				return;
			}
			throw err;
		}
		if (threadLeft() || stoppedByUserStamp(epoch)) throw new SessionStartRefusedError(404);
		sid = takeSession(opened);
		// Defensive: the session opened again is the same thread today; were it another id, a stop
		// there must still reach this turn.
		_liveTurnEpochs.set(epoch, sid);
		res = await sendRun();
	}

	// Rate limited — show feedback, wait (at most RUN_RETRY_AFTER_MAX_MS), and retry once
	if (res.status === 429 && !retried) {
		// A turn stopped before this answer shows no retry notice and clears none: the screen may be
		// a newer turn's by now.
		const notice = !stoppedByUserStamp(epoch);
		if (notice) retryStatus = { attempt: 1, maxAttempts: 1 };
		await retryWait(retryAfterWaitMs(res.headers.get('Retry-After')));
		if (notice) retryStatus = null;
		retried = true;
		res = await sendRun();
	}

	// Provider error (502/503) — retry once after 2s (Vertex AI cold start). Not the server's own
	// 503 for a restart or a data restore: the message was not run, the instance is going away, and
	// a second send would meet a refused connection or a proxy's 502 instead of the reason.
	const refusedUnrun = res.status === 503 && refusedUnrunCode(res.status, await errorBodyOf(res)) !== undefined;
	// Nor the 503 that says the message's key could not be checked: it is sent again below, after
	// the wait the server names.
	const keyUnchecked = res.status === 503 && bodyCode(await errorBodyOf(res)) === 'turn_unknown';
	// A document no reader took was already held for a place: sending it again at once only waits again.
	const documentBusy = res.status === 503 && bodyCode(await errorBodyOf(res)) === 'document_busy';
	if ((res.status === 502 || res.status === 503) && !retried && !refusedUnrun && !keyUnchecked && !documentBusy) {
		// As after a rate limit: a turn stopped before this answer shows no notice and clears none.
		const notice = !stoppedByUserStamp(epoch);
		if (notice) retryStatus = { attempt: 1, maxAttempts: 1, reason: 'retry' };
		await retryWait(2000);
		if (notice) retryStatus = null;
		retried = true;
		res = await sendRun();
	}

	// The answers to this message's key (`client_key`): the same message is running, is being
	// prepared, has run to its end, or could not be checked. None of them starts a run, and none
	// is followed by a send of anything but this same request.
	let keyedWaits = 0;
	/** The wait ran out, or was cut (a stop, another thread): the message is failed, for a tap.
	 *  `error` is said only when the wait ran out. `mayRun`: the server may start or have started
	 *  the turn (it was being prepared, or a send was cut off on its way), so the message is also
	 *  unconfirmed and nothing sends it again without asking first. `stopped`: the user's stop cut
	 *  the wait, so nothing sends it again by itself either. */
	const failKeyedTurn = (error: string | null, mayRun: boolean, stopped = false): void => {
		if (sessionId === sid && _resumeGeneration === turnGen) {
			if (turn.userMsg) {
				turn.userMsg.queued = false;
				turn.userMsg.failed = true;
				if (mayRun) turn.userMsg.sendUnconfirmed = true;
				if (stopped) turn.userMsg.stoppedByUser = true;
			}
			const a = turn.assistantMsg ? messages.indexOf(turn.assistantMsg) : -1;
			if (a >= 0 && !messages[a]!.content) messages.splice(a, 1);
			if (error !== null) {
				chatError = error;
				chatErrorDetail = null;
			}
			// The streaming state is this opening's only while it is shown: another thread opened
			// meanwhile may be running a turn of its own.
			endStreaming(turn.assistantMsg);
			streamingActivity = 'idle';
			streamingToolName = null;
			streamingToolPhase = null;
			retryStatus = null;
			// Saved as shown, so a reload shows the message as it ended.
			persistChat();
			return;
		}
		// The thread was opened again or left before this answer: the message is marked where it is
		// kept now, the list shown again or the thread's saved copy. The streaming state and the
		// error stay the other opening's. In the list shown again only while no newer turn or
		// re-attach holds the stream (`ownUserMsg`): a run attached there may be this very message's.
		const sent = turn.userMsg;
		if (!sent) return;
		if (sessionId === sid) {
			const shown = ownUserMsg();
			if (!shown) return;
			shown.queued = false;
			shown.failed = true;
			if (mayRun) shown.sendUnconfirmed = true;
			if (stopped) shown.stoppedByUser = true;
			persistChat();
			return;
		}
		markFailedInSavedThread(sid, sent, false, mayRun, stopped);
	};
	/** Clears what the bubble said went wrong, and drops the empty answer: nothing new runs here. */
	const settleKeyedBubble = (): void => {
		const own = turn.userMsg;
		if (own) {
			own.queued = false;
			own.failed = false;
			own.failedOffline = false;
			own.sendUnconfirmed = false;
			own.noResponse = false;
			own.stoppedByUser = false;
		}
		// The list, the streaming state and the error belong to this opening of this thread; after a
		// switch (or a reopen) they are another chat's, and are left as it has them.
		if (sessionId !== sid || _resumeGeneration !== turnGen) return;
		const a = turn.assistantMsg ? messages.indexOf(turn.assistantMsg) : -1;
		if (a >= 0 && !messages[a]!.content && !messages[a]!.blocks?.length && !messages[a]!.toolCalls?.length) messages.splice(a, 1);
		endStreaming(turn.assistantMsg);
		streamingActivity = 'idle';
		streamingToolName = null;
		streamingToolPhase = null;
		retryStatus = null;
		chatError = null;
		chatErrorDetail = null;
	};
	/** Whether `res` was such an answer, which this then saw through. False when it was not, or
	 *  when a send again got another answer, which is then in `res`. `shared`: the busy poll's own
	 *  controller, which a stop cuts; without it the waits here get one of their own. */
	const answerTurnKey = async (shared?: AbortController): Promise<boolean> => {
		for (;;) {
			const answer = await turnKeyAnswerIn(res);
			if (answer === null) return false;
			if (answer.code === 'turn_stopped') {
				// Stopped before it started, by this tab or from elsewhere: nothing ran, and nothing is
				// sent again. It ends as a stopped message, without an error.
				failKeyedTurn(null, false, true);
				return true;
			}
			if (answer.code === 'turn_already_ran') {
				// Run to its end already: the conversation is loaded, nothing is started.
				settleKeyedBubble();
				if (sessionId === sid && _resumeGeneration === turnGen) {
					await reconcileThread();
					drainQueueSoon(100);
				}
				return true;
			}
			if (answer.code === 'turn_in_progress' && answer.runId !== undefined) {
				// Running: its stream is attached. A run that ended before that (404) is loaded.
				settleKeyedBubble();
				if (sessionId !== sid || _resumeGeneration !== turnGen) return true;
				const epochBefore = streamEpoch;
				lastAppliedSeq = 0;
				await reattachRun(sid, answer.runId, 0, turnGen);
				if (streamEpoch === epochBefore && sessionId === sid && _resumeGeneration === turnGen) await reconcileThread();
				return true;
			}
			// Still being prepared, or not checked: the same request again after the named wait.
			if (keyedWaits >= TURN_KEY_MAX_WAITS) {
				failKeyedTurn(answer.code === 'turn_unknown' ? mapApiError(503, '', undefined, true) : t('chat.error_busy'), answer.code === 'turn_in_progress');
				return true;
			}
			// A stop given while no wait was open (before this answer came, or between two waits) is
			// this turn's too: no further wait, nothing sent again.
			if (stoppedByUserStamp(epoch)) {
				failKeyedTurn(null, answer.code === 'turn_in_progress', true);
				return true;
			}
			keyedWaits++;
			const controller = shared ?? new AbortController();
			if (!shared) _queuePollController = controller;
			try {
				// run-group-starter: the wait the server names before the same message is sent again.
				await new Promise<void>((resolve) => {
					const timer = setTimeout(resolve, turnKeyWaitMs(answer.retryAfterMs));
					controller.signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
				});
				if (controller.signal.aborted || sessionId !== sid || stoppedByUserStamp(epoch)) {
					failKeyedTurn(null, answer.code === 'turn_in_progress', _userStoppedPolls.has(controller) || stoppedByUserStamp(epoch));
					return true;
				}
				res = await sendAgain(controller.signal);
			} catch (err) {
				// Cut on its way: it may have reached the server.
				if (controller.signal.aborted) { failKeyedTurn(null, true, _userStoppedPolls.has(controller) || stoppedByUserStamp(epoch)); return true; }
				throw err;
			} finally {
				if (!shared && _queuePollController === controller) _queuePollController = null;
			}
		}
	};
	if (await answerTurnKey()) return;

	// Session still running a previous turn (common on mobile PWA: iOS Safari
	// pauses JS when backgrounded → SSE drops → client thinks idle → user resends
	// → server says 409). Show the message as queued, not failed, and poll until
	// the previous run completes.
	// The server holds the message while the review of the last run is open: a new run would
	// replace it. The message waits, first in the queue, and the review card is fetched; the
	// answer to the review sends it. Read before the question fast-fail below and in every poll,
	// since the review can be what answers there too.
	const holdForReview = async (): Promise<void> => {
		// Stopped meanwhile: the message is not put back to wait for the review, whose answer would
		// send it. The server refused it, so it ends as refused, and stopped.
		if (stoppedByUserStamp(epoch)) throw new SessionStartRefusedError(409);
		if (_queuePollController) {
			_queuePollController.abort();
			_queuePollController = null;
		}
		// The thread was left or opened again meanwhile: the list belongs to another opening now.
		// The message still waits for the review, in the thread it was typed in.
		if (sessionId !== sid || _resumeGeneration !== turnGen) {
			endStreaming(turn.assistantMsg);
			streamingActivity = 'idle';
			streamingToolName = null;
			streamingToolPhase = null;
			requeueHeldInThread(sid, turn, task, files);
			return;
		}
		const held = messages[userMsgIdx];
		let id: string | null = null;
		if (held) {
			id = held.queueId ?? newQueueId();
			held.queueId = id;
			held.queued = true;
			held.failed = false;
			if (!messageQueue.some((q) => q.id === id)) {
				messageQueue.unshift({ id, task, ...(files && files.length > 0 ? { files } : {}), ...(runOptions ? { runOptions } : {}), turnKey: turnKeyOf(held) });
			}
			persistChatNow();
		}
		if (messages[assistantIdx] && !messages[assistantIdx]!.content) {
			messages.splice(assistantIdx, 1);
		}
		endStreaming(turn.assistantMsg);
		streamingActivity = 'idle';
		streamingToolName = null;
		streamingToolPhase = null;
		const answered = await fetchChangeset();
		if (sessionId !== sid || _resumeGeneration !== turnGen || held === undefined || id === null) return;
		if (pendingChangeset) { _heldWithoutCard = null; return; }
		// No card, although the server holds the message. Answered without one, the review is
		// gone by now (answered elsewhere, its files put back): the message goes once more. Not
		// answered, or held again right after that try, the card cannot be shown: the message
		// is failed, for a tap to send again, instead of asking the server again and again.
		if (answered && _heldWithoutCard !== id) {
			_heldWithoutCard = id;
			drainQueueSoon(100);
			return;
		}
		_heldWithoutCard = null;
		const at = messageQueue.findIndex((q) => q.id === id);
		if (at >= 0) messageQueue.splice(at, 1);
		held.queued = false;
		held.failed = true;
		persistChatNow();
		// The messages behind it do not wait on it: each is sent and, held the same way, failed the same way.
		drainQueueSoon(100);
	};

	if (res.status === 409 && await reviewPendingIn(res)) {
		await holdForReview();
		return;
	}

	// Polling would not help: only the owner's answer, or a new chat, lets a run start here.
	const refusedForOwnerReview = (): void => {
		// The messages and the error belong to this opening of this thread; after a switch (or a
		// reopen) they are another list.
		if (sessionId === sid && _resumeGeneration === turnGen) {
			if (messages[userMsgIdx]) {
				messages[userMsgIdx]!.queued = false;
				messages[userMsgIdx]!.failed = true;
			}
			if (messages[assistantIdx] && !messages[assistantIdx]!.content) {
				messages.splice(assistantIdx, 1);
			}
			chatError = t('changeset.review_pending_owner');
			chatErrorDetail = null;
		}
		endStreaming(turn.assistantMsg);
		streamingActivity = 'idle';
		streamingToolName = null;
		streamingToolPhase = null;
		// The messages behind it do not wait on it: each is sent and, refused the same way,
		// failed the same way.
		if (sessionId === sid && _resumeGeneration === turnGen) drainQueueSoon(100);
	};
	if (res.status === 409 && await ownerReviewPendingIn(res)) {
		refusedForOwnerReview();
		return;
	}

	if (res.status === 409) {
		// Fast-fail when we already know the engine is blocked on a prompt
		// from this client. Polling for up to 6 min won't unblock anything —
		// the run will only progress once the user answers, and a bare
		// "Agent arbeitet noch — wartet…" banner with the actual prompt
		// hidden somewhere is exactly the dead-end the user reported.
		if (hasAnyPendingPrompt()) {
			// If a prior 409 poll loop is still running (re-entrant call before
			// its finally block ran), cut it now so its tick doesn't flip
			// `isStreaming` back on after we clear it below.
			if (_queuePollController) {
				_queuePollController.abort();
				_queuePollController = null;
			}
			if (messages[userMsgIdx]) {
				messages[userMsgIdx]!.queued = false;
				messages[userMsgIdx]!.failed = true;
			}
			if (messages[assistantIdx] && !messages[assistantIdx]!.content) {
				messages.splice(assistantIdx, 1);
			}
			chatError = t('chat.error_blocked_by_prompt');
			chatErrorDetail = null;
			endStreaming(turn.assistantMsg);
			streamingActivity = 'idle';
			streamingToolName = null;
			streamingToolPhase = null;
			return;
		}
		if (messages[userMsgIdx]) {
			messages[userMsgIdx]!.queued = true;
			messages[userMsgIdx]!.failed = false;
		}
		const POLL_MS = 3000;
		const MAX_POLLS = 120; // 6 min of polls — long enough to cover heavy research runs (an answer whose body never ends adds up to ERROR_BODY_MS to its poll)
		const pollController = new AbortController();
		_queuePollController = pollController;
		const signal = pollController.signal;
		let bailedOut = false;
		let heldForReview = false;
		let heldByOwnerReview = false;
		let answeredForKey = false;
		try {
			for (let attempt = 1; attempt <= MAX_POLLS && res.status === 409; attempt++) {
				// Stop / thread-switch: drop out of the loop without another fetch.
				// `sessionId !== sid` catches navigation to a different thread; the
				// messages[] reactive store has been reassigned to the other thread
				// by then, so we must not mutate userMsgIdx after this point.
				// A stop given before this poll opened (before the first busy answer) is this turn's too.
				if (signal.aborted || sessionId !== sid || stoppedByUserStamp(epoch)) { bailedOut = true; break; }
				retryStatus = { attempt, maxAttempts: MAX_POLLS, reason: 'busy' };
				// Interruptible sleep — abort resolves immediately so stop feels instant.
				await new Promise<void>((resolve) => {
					const t = setTimeout(resolve, POLL_MS);
					signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
				});
				if (signal.aborted || sessionId !== sid || stoppedByUserStamp(epoch)) { bailedOut = true; break; }
				try {
					res = await sendAgain(signal);
				} catch (err) {
					if (signal.aborted) { bailedOut = true; break; }
					throw err;
				}
				if (res.status === 409 && await reviewPendingIn(res)) { heldForReview = true; break; }
				if (res.status === 409 && await ownerReviewPendingIn(res)) { heldByOwnerReview = true; break; }
				// An answer to this message's key is seen through; one that ends on another answer
				// (busy again, a review) is read as any poll's answer, and the poll goes on.
				if (await turnKeyAnswerIn(res) !== null) {
					if (await answerTurnKey(pollController)) { answeredForKey = true; break; }
					if (res.status === 409 && await reviewPendingIn(res)) { heldForReview = true; break; }
					if (res.status === 409 && await ownerReviewPendingIn(res)) { heldByOwnerReview = true; break; }
				}
			}
		} finally {
			retryStatus = null;
			_queuePollController = null;
		}

		if (heldForReview) {
			await holdForReview();
			return;
		}
		if (heldByOwnerReview) {
			refusedForOwnerReview();
			return;
		}
		if (answeredForKey) return;

		if (bailedOut) {
			// Only mutate the reactive messages[] if we're still on the same
			// session — otherwise the store now belongs to a different thread. In the same thread
			// opened again the list is a new one: the message is found by its key, the answer
			// bubble only as the object this turn made.
			if (sessionId === sid) {
				const own = ownUserMsg();
				if (own) {
					own.queued = false;
					own.failed = true;
					if (_userStoppedPolls.has(pollController) || stoppedByUserStamp(epoch)) own.stoppedByUser = true;
				}
				const a = turn.assistantMsg ? messages.indexOf(turn.assistantMsg) : -1;
				if (a >= 0 && !messages[a]!.content) messages.splice(a, 1);
			}
			endStreaming(turn.assistantMsg);
			streamingActivity = 'idle';
			streamingToolName = null;
			streamingToolPhase = null;
			return;
		}

		const own = ownUserMsg();
		if (own) own.queued = false;
	}

	if (!res.ok || !res.body) {
		endStreaming(turn.assistantMsg);
	streamingActivity = 'idle';
	streamingToolName = null;
	streamingToolPhase = null;
		// HTTP 401 on /run means the lynox_session cookie is invalid or expired —
		// not the LLM API key. Show the honest copy and bounce to /login so the
		// user can re-authenticate instead of digging in Settings for a key that
		// isn't the problem.
		if (res.status === 401) {
			handleSessionExpired(assistantIdx, userMsgIdx);
			return;
		}
		chatErrorDetail = (await errorBodyOf(res)) || `HTTP ${res.status}`;
		if (isKeyInputRefusal(res.status, chatErrorDetail)) {
			// The message read as carrying a key in a chat that takes none (a mandate's): the server
			// kept nothing of it, and this page drops it too, so it is neither stored here nor sent
			// again by a retry. The message field was emptied when it was sent.
			if (messages[assistantIdx] && !messages[assistantIdx]!.content) messages.splice(assistantIdx, 1);
			if (messages[userMsgIdx] === turn.userMsg) messages.splice(userMsgIdx, 1);
			// This browser's saved copy of the refused message's thread can hold it: a queued message
			// is saved with its text, and its thread is saved again as it leaves the queue. The copy of
			// that thread is cleaned by itself, since the helper may have moved to another one meanwhile.
			dropFromSavedThread(sid, turn.userMsg?.content ?? display, task);
			// The text goes back into the message field, in memory only, so a false alarm costs no
			// retyping; that field is never stored.
			const returned = composerDraft !== null && composerDraft(display);
			keyRefusalReset?.();
			chatError = t(returned ? 'chat.mandate_key_input_returned' : 'chat.mandate_key_input');
			chatErrorDetail = null;
			return;
		}
		chatError = documentRefusalText(res.status, chatErrorDetail ?? '') ?? noLlmKeyText(res.status, chatErrorDetail ?? '') ?? mapApiError(res.status, chatErrorDetail ?? '', refusedUnrunCode(res.status, chatErrorDetail ?? ''), true);
		// Remove empty assistant message and mark user message as failed
		if (messages[assistantIdx] && !messages[assistantIdx]!.content) messages.splice(assistantIdx, 1);
		if (messages[userMsgIdx]) {
			messages[userMsgIdx]!.failed = true;
			// A 502 or 503 without a code: the instance did not answer, and whether the turn began is
			// not known. The bubble says so instead of "not sent".
			if ((res.status === 502 || res.status === 503) && bodyCode(chatErrorDetail ?? '') === undefined) messages[userMsgIdx]!.noResponse = true;
		}
		return;
	}

	turn.streaming = true;
	// The server took the run, and with it where this chat came from: no later run carries it.
	// (The prefill was spent when the payload took the origin.)
	// This device keeps it as the chat's way back.
	if (payload['context'] !== undefined && (payload['context'] as { kind?: unknown }).kind === 'contained-origin') {
		containedOrigin = null;
		const origin = (payload['context'] as { id?: unknown }).id;
		if (typeof origin === 'string' && origin !== '') recordOrigin(sid, origin);
	}
	const reader = res.body.getReader();
	const decoder = new TextDecoder();
	let buffer = '';
	lastAppliedSeq = 0; // fresh run → reset the resume checkpoint
	// Set when a terminal `done` event arrives → the run reached a real end. If
	// the stream instead ends WITHOUT one (EOF/throw), it dropped mid-run and we
	// try to re-attach to the still-live run (#83) instead of ending blind.
	//
	// `error` is DELIBERATELY not terminal here (it was until 2026-08-23). The
	// engine emits `type:'error'` for two different things, and until the `fatal`
	// flag landed the wire did not distinguish them at all: a dead turn
	// (`agent.ts` absolute-iteration limit) and a
	// non-fatal incident it recovers from — `stream.ts` reports an unparsable
	// tool input, substitutes `input:{}` and CONTINUES the turn. Counting the
	// second as terminal short-circuited this whole block, so the run kept going
	// (measured: 152 s, four spawned sub-agents, `completed`/`end_turn`) while the
	// user's bubble read "not sent — tap to retry". The only offered action was
	// the expensive one, on a turn that was already being billed.
	// Which of the two it was is the SERVER's to answer, exactly as for a dropped
	// stream — so an `error` now routes into the same probe instead of deciding
	// blind.
	let sawTerminal = false;
	let sawErrorEvent = false;
	// What is left of the stream once `done` is read: the follow-up chips may still come
	// (`follow_ups_after_done`). The turn ends here; `drainLateFollowUps` reads the rest.
	let lateTail: string[] | null = null;

	try {
		reading: while (true) {
			const { done, value } = await reader.read();
			if (done) break;

			buffer += decoder.decode(value, { stream: true });
			const lines = buffer.split('\n');
			buffer = lines.pop() ?? '';

			let eventType = '';
			let eventSeq = 0;
			for (let li = 0; li < lines.length; li++) {
				const line = lines[li]!;
				if (line.startsWith('id: ')) {
					// PR-D: resumable-stream seq. Captured here so a future
					// re-subscribe (PR-E) can resume with `?since=lastAppliedSeq`.
					const s = parseInt(line.slice(4), 10);
					if (Number.isFinite(s)) eventSeq = s;
				} else if (line.startsWith('event: ')) {
					eventType = line.slice(7);
				} else if (line.startsWith('data: ') && eventType) {
					try {
						const data = JSON.parse(line.slice(6)) as Record<string, unknown>;
						if (eventType === 'done') sawTerminal = true;
						else if (eventType === 'error' && !isRecoveredError(data)) sawErrorEvent = true;
						// The events write into the open chat by index, and into its shared state (the
						// card of a question). Once another thread is open, or a newer run or re-attach
						// owns that state, they are not this run's to write; the run's end is still read
						// above.
						if (streamEpoch === epoch && sessionId === sid) {
							// The user message's index is read only for an error not deferred, never here.
							const bubbleAt = ownBubbleIdx();
							handleSSEEvent(eventType, data, bubbleAt, userMsgIdx, { deferErrorDisposition: true, threadId: sid });
							if (eventSeq > 0) lastAppliedSeq = eventSeq;
						}
					} catch { /* skip malformed SSE events */ }
					if (sawTerminal) {
						lateTail = [...lines.slice(li + 1), buffer];
						break reading;
					}
					eventType = '';
					eventSeq = 0;
				}
			}
		}
	} catch {
		// SSE connection error — the client NEVER re-POSTs /run from here
		// (2026-08-14, thread 861f3e4b: four run rows sharing one prompt_hash).
		// The old "pre-run" retry slept 2 s and re-POSTed the same payload
		// whenever the stream died with zero applied seq events, treating that
		// as "the run never started". False negative: a run whose provider is
		// erroring/backing off server-side can be minutes live while streaming
		// nothing seq'd (the measured run: 52 s), so the re-POST minted a
		// duplicate billed run out of a transport hiccup. Whether the run is
		// still alive is the SERVER's to answer — the re-attach below asks
		// /runs/active and either takes over the live run or leaves the turn
		// failed for the user's explicit tap-to-retry (chat.send_failed).
	} finally {
		// After `done` the reader is handed to `drainLateFollowUps` below, which closes it.
		// `cancel` returns a promise: a rejection is caught by `.catch`, a synchronous throw by `try`.
		if (lateTail === null) {
			try { void reader.cancel().catch(() => { /* already closed */ }); } catch { /* already closed */ }
		}
	}
	if (lateTail !== null) {
		const bubble = turn.assistantMsg;
		void drainLateFollowUps(reader, decoder, lateTail, (suggestions) => {
			// The bubble by object: the thread may have been opened again since (a new list), or
			// another one opened; then the chips arrive with the stored turn on reload instead.
			const at = bubble ? messages.indexOf(bubble) : -1;
			const target = at >= 0 ? messages[at] : undefined;
			if (!target || target.role !== 'assistant') return;
			target.followUps = suggestions;
			persistChat();
		});
	}

	// Stream ended without a terminal done/error while still marked streaming.
	// Three things this must NOT misread:
	//  - a deliberate stop (abortRun): the server ends an aborted stream
	//    terminal-less, and isStreaming only flips after the /abort round-trip —
	//    the epoch stamp tells them apart;
	//  - a thread switch: the read loop of the OLD run keeps running while
	//    `messages` already belongs to the new thread — every mutation below
	//    is sid-guarded (same reasoning as the 409 path above);
	//  - a run that FINISHED inside the drop window: absent from /runs/active
	//    but its answer is already persisted — see the transcript check.
	// Otherwise: ask the SERVER whether the run is still live; re-attach to its
	// resumable stream so the continuation AND any pending prompt recover live —
	// the user never has to reload from history (the #83 bug).
	let reconciledAfterDrop = false;
	// The condition itself lives in `shouldProbeServerAfterStream` — a pure
	// function, so the rule that decides whether a turn gets asked about can be
	// asserted directly instead of through a source-text match on this file.
	if (shouldProbeServerAfterStream({
		sawDone: sawTerminal,
		sawErrorEvent,
		isStreaming,
		userStopped: stoppedByUserStamp(epoch),
	})) {
		if (sessionId === sid) {
			const reattachOutcome = await reattachToActiveRun(sid, assistantIdx);
			if (reattachOutcome === 'took-over') {
				return; // the re-attach owns streaming state + persistence + queue drain
			}
			// No live run to recover and the stream never reached a terminal
			// event. The client does NOT re-POST the payload (see the catch
			// above) — the next attempt is the user's explicit tap on the failed
			// message. Only a turn that never rendered anything counts as "not
			// sent": a partial answer stays standing (incl. chips/pills —
			// follow-ups and knowledge-write chips intentionally never populate
			// content/blocks/toolCalls).
			const dropped = messages[assistantIdx];
			if (dropped && dropped.role === 'assistant' && !dropped.content && !dropped.blocks?.length && !dropped.toolCalls?.length
				&& !dropped.followUps?.length && !dropped.knowledgeWrites?.length) {
				// Absent from /runs/active does NOT prove "never started": the
				// run may have finished in the drop window with the answer
				// already persisted. Labeling that "not sent" makes tap-to-retry
				// re-run an already-answered (billed) turn — the duplicate-run
				// outcome this whole change exists to prevent. Ask the
				// transcript: only a thread still ending on OUR user message is
				// honestly unsent.
				let answered = false;
				let transcriptReached = false;
				try {
					const enc = encodeURIComponent(sid);
					const r = await fetch(`${getApiBase()}/threads/${enc}/messages`);
					if (r.ok) {
						const md = await r.json() as { messages?: Array<{ role?: string }> };
						// Set only AFTER the body parses as OUR shape. A 200 whose body is
						// not our JSON is the signature of a captive portal — precisely
						// what sits between client and server at the moment a network
						// comes back. Marking "reached" on the status line alone turns
						// that into "the server confirmed an unanswered thread", which is
						// the strongest licence there is to re-fire a billed turn.
						if (Array.isArray(md.messages)) {
							transcriptReached = true;
							answered = md.messages.at(-1)?.role === 'assistant';
						}
					}
				} catch { /* unreachable or unparseable — see failedOffline below */ }
				if (!answered) {
					messages.splice(assistantIdx, 1);
					if (messages[userMsgIdx]) {
						messages[userMsgIdx]!.failed = true;
						// Mark HOW we know. If neither probe reached the server we are
						// guessing, and the `online` listener below used to act on that
						// guess by re-POSTing the turn — re-running and re-billing a run
						// that may well have completed during the outage. Both probes
						// failing together is not an edge case: it is the normal shape
						// of "the network went away", which is also the commonest reason
						// the SSE stream dropped in the first place.
						// The predicate is the TRANSCRIPT alone, not a conjunction with
						// the registry outcome. `no-run` means the registry answered
						// "nothing live" — it does NOT answer "and nothing was ever
						// persisted", which is the question this branch is deciding.
						// `no-run` + unreachable transcript is therefore just as blind as
						// `unreachable` + unreachable transcript, but the conjunction
						// scored it `false` and sent it down the unverified path.
						// Conversely a REACHED transcript settles it on its own: we are
						// in the `!answered` branch, so the server said the thread still
						// ends on our user message.
						messages[userMsgIdx]!.failedOffline = !transcriptReached;
					}
					// An `error` event already put the upstream reason in `chatError`
					// (provider 401, content policy, …). Overwriting it with the generic
					// connection copy would replace a specific, actionable message with a
					// wrong one — the stream did not drop, the engine reported.
					if (!sawErrorEvent) {
						chatError = t('chat.error_connection');
						chatErrorDetail = null;
					}
				} else {
					// The run FINISHED in the drop window and its answer is persisted.
					// Doing nothing here left the empty assistant bubble standing and
					// the billed answer invisible until a manual reload — the exact
					// outcome the sibling non-takeover path fixes with reconcileThread()
					// one screen up. Mirror it — INCLUDING the two lines that make it
					// work: `reconcileThread` opens with `if (isStreaming) return`, and
					// at this point in `_executeRun` `isStreaming` is still true (it is
					// only cleared below, after this whole block). Copying the call
					// without the state reset made it a guaranteed no-op — the bubble
					// stayed and the answer stayed invisible, i.e. exactly the bug this
					// branch claims to fix.
					messages.splice(assistantIdx, 1);
					endStreaming(turn.assistantMsg);
					streamingActivity = 'idle';
					// The turn DID answer. An error banner left standing over that
					// answer reads "Etwas ist schiefgelaufen. Versuche es nochmal" above
					// the very reply it is denying — and invites exactly the second,
					// billed send this change exists to prevent. The toast already
					// carried the incident (a lost tool call is worth telling); it is
					// the retry-shaped banner that becomes false once the server
					// confirms an answer.
					chatError = null;
					chatErrorDetail = null;
					await reconcileThread();
					reconciledAfterDrop = true;
				}
			} else if (reattachOutcome === 'no-run' && dropped?.role === 'assistant' && !sawErrorEvent) {
				// A partial answer stays standing — but the run that produced it is
				// over, and the stream of an aborted run ends without `done`, so the
				// note the server wrote for it ("Turn interrupted", a loop break, a
				// cap) never arrived. Without this the user saw thinking or half a
				// text and no word that the turn had stopped; only a reload showed it.
				//
				// NOT reconcileThread(): the server does not persist an answer the
				// abort cut off, so adopting the transcript deletes text the user has
				// already read. The note goes BEHIND the bubble instead.
				//
				// Only on `no-run`: the registry answered that nothing is live. On
				// `unreachable` we do not know that, and a run still going would end
				// on a note that is not there yet — so nothing is added. Not after an
				// `error` event either: its banner and toast already said it.
				try {
					const r = await fetch(`${getApiBase()}/threads/${encodeURIComponent(sid)}/messages`);
					if (r.ok) {
						const localUserTurns = messages.filter((m) => m.role === 'user' && !m.queued && !m.failed && !m.held && m.content.trim().length > 0).length;
						const note = trailingTurnNote(await r.json(), localUserTurns);
						// The bubble by object, after the awaits: opening the thread again
						// in between replaces `messages` (same session id, so an id check
						// would pass), and an index into the new list points elsewhere.
						const bubbleIdx = turn.assistantMsg ? messages.indexOf(turn.assistantMsg) : -1;
						if (note && bubbleIdx >= 0) {
							appendNoteOnce(messages, bubbleIdx, note, (n) => ({ role: 'assistant' as const, content: '', note: n }));
						}
					}
				} catch { /* transcript unreachable: the partial answer stays as it was */ }
			}
		}
	}

	// The streaming state is the open chat's. A run started since (in a new chat, or in this one
	// opened again) owns it now, and this run's end leaves it as that run has it. Another thread
	// opened since without a run of its own has its own state too (the card of a question waiting
	// there): this run's end leaves it.
	if (streamEpoch === turn.epoch && sessionId === sid) {
		endStreaming(turn.assistantMsg);
		streamingActivity = 'idle';
		streamingToolName = null;
		streamingToolPhase = null;
		pendingPermission = null;
		pendingTabsPrompt = null;
		retryStatus = null;
	}

	// Strip a follow-up trailer a model wrote into its reply (`stripFollowUpTrailer`). It sets no
	// pills: they come only from a suggest_follow_ups call, which arrives after `done`.
	// Skipped after a reconcile: `messages` was just replaced from the server, so
	// `assistantIdx` no longer addresses this turn's bubble — and the reconciled
	// messages already carry whatever the server persisted.
	// Only on the run's own bubble: after a switch the index addresses a message of another
	// thread, and this would strip and mark that one. The bubble is the run's own while it is the
	// same object, or while the run's thread is open and no newer run or re-attach owns it (its
	// copy loaded again, which the read loop above wrote into).
	const ownBubble = messages[assistantIdx] === turn.assistantMsg || (streamEpoch === epoch && sessionId === sid);
	const bubbleAt = reconciledAfterDrop || !ownBubble ? -1 : ownBubbleIdx();
	const lastMsg = bubbleAt < 0 ? undefined : messages[bubbleAt];
	if (lastMsg && lastMsg.role === 'assistant') stripFollowUpTrailer(lastMsg);

	persistChat();

	// Refresh thread list so sidebar reflects updated ordering
	void loadThreads();

	// The first-turn auto-title is written server-side asynchronously (a fast-tier
	// LLM call landing ~1-3s after the run ends), so the loadThreads above — and the
	// early one on first output — race ahead of it and pick up only the naive
	// placeholder title. Re-poll a couple of times on a new thread's first turn so
	// the upgraded title surfaces live in the sidebar + header without a manual
	// refresh. Safe: the server's no-clobber guard means a manual rename still wins.
	if (userMsgIdx === 0) {
		setTimeout(() => { void loadThreads(); }, 2500);
		setTimeout(() => { void loadThreads(); }, 6000);
	}

	// Process queue: send next queued message. Small delay so the UI updates before the next
	// run starts; a review this run left open holds it (`drainQueueSoon`). Only the queue of the
	// thread this run ran in, as it was opened then: a thread shown since has its own queue and
	// review, and its opening drains them.
	if (sessionId === sid && _resumeGeneration === turnGen) drainQueueSoon(100);
}

/**
 * Mirror a turn's delegation state into the Context sidebar.
 *
 * Aggregated across every batch on the turn. The panel is a single view and
 * used to be fed from one `msg.spawn` object, so with two concurrent
 * `spawn_agent` calls it showed only whichever fired last. The inline transcript
 * is the exact, per-batch view; this stays the roll-up.
 */
function syncSpawnContext(msg: ChatMessage): void {
	const children = Object.values(msg.subAgents ?? {});
	if (children.length === 0) return;
	// Keyed by NAME because that is what the panel renders — which means an
	// ambiguous name gets NO entry rather than one twin's tool shown for both.
	// The inline transcript is the exact, id-keyed view.
	const nameCounts = new Map<string, number>();
	for (const c of children) nameCounts.set(c.name, (nameCounts.get(c.name) ?? 0) + 1);
	const lastTool: Record<string, string> = {};
	for (const c of children) {
		if (nameCounts.get(c.name) !== 1) continue;
		const last = c.toolCalls[c.toolCalls.length - 1];
		if (last) lastTool[c.name] = last.name;
	}
	setContext({
		type: 'spawn',
		title: 'spawn_agent',
		spawnAgents: children.map((c) => c.name),
		spawnRunning: children.filter((c) => c.status === 'running').map((c) => c.name),
		spawnDone: children
			.filter((c) => c.status !== 'running')
			.map((c) => ({ name: c.name, ok: c.status === 'done', refused: c.status === 'refused', elapsedS: c.elapsedS ?? 0 })),
		spawnLastTool: lastTool,
		spawnElapsedS: Math.max(0, ...Object.values(msg.spawns ?? {}).map((sp) => sp.elapsedS)),
	});
}

/**
 * Read what a run stream still carries after `done`: the follow-up chips, sent by the server
 * once the run is over (`follow_ups_after_done`). Only the main agent's `suggest_follow_ups`
 * call counts; anything else is ignored. The stream ends without one when there are no chips,
 * and every read error ends it the same way. Closes the reader.
 */
export async function drainLateFollowUps(
	reader: ReadableStreamDefaultReader<Uint8Array>,
	decoder: TextDecoder,
	tail: string[],
	apply: (suggestions: FollowUpSuggestion[]) => void,
): Promise<void> {
	let pending = tail.join('\n');
	let eventType = '';
	const take = (line: string): void => {
		if (line.startsWith('event: ')) { eventType = line.slice(7); return; }
		if (!line.startsWith('data: ') || !eventType) return;
		const type = eventType;
		eventType = '';
		if (type !== 'tool_call') return;
		try {
			const data = JSON.parse(line.slice(6)) as Record<string, unknown>;
			if (data['name'] !== 'suggest_follow_ups' || isChildEvent(data['subAgentId'], data['subAgent'])) return;
			const fu = followUpsFromToolInput(data['input']);
			if (fu.length > 0) apply(fu);
		} catch { /* a malformed event is no chips */ }
	};
	try {
		while (true) {
			const lines = pending.split('\n');
			pending = lines.pop() ?? '';
			for (const line of lines) take(line);
			const { done, value } = await reader.read();
			if (done) break;
			pending += decoder.decode(value, { stream: true });
		}
		for (const line of pending.split('\n')) take(line);
	} catch {
		/* the stream broke: no chips */
	} finally {
		try { void reader.cancel().catch(() => { /* already closed */ }); } catch { /* already closed */ }
	}
}

/** `deferErrorDisposition`: do NOT decide the turn's fate on an `error` event —
 *  show it, but leave "is this turn dead" to the caller, which asks the server.
 *  Both stream readers pass it: `_executeRun` probes `/runs/active` and the
 *  transcript after the stream; `reattachRun` reconciles to the persisted
 *  transcript after the stream's `done`. */
/** The events that add to what a message shows. */
const FRAME_CONTENT_EVENTS: ReadonlySet<string> = new Set(['text', 'thinking', 'thinking_done', 'tool_call', 'tool_progress', 'tool_result', 'turn_end', 'error', 'warning', 'prompt', 'prompt_tabs', 'secret_prompt', 'pipeline_start', 'pipeline_progress']);

function handleSSEEvent(type: string, data: Record<string, unknown>, idx: number, userIdx: number, opts?: { deferErrorDisposition?: boolean; threadId?: string }): void {
	// Any event arriving counts as proof the connection is alive. Drives the
	// "Verbindung scheint langsam" hint in StreamingActivityBar when the gap
	// grows beyond the server heartbeat interval (~10s).
	lastEventAt = Date.now();
	const msg = messages[idx];
	if (!msg) return;
	// An answer of the engine that said this message's documents may show in a frame covered the
	// text it delivered, not what a run adds to it later (a read loop that writes on into the
	// copy a read of the thread delivered): only the run's own `done` says it again.
	if (msg.frames !== undefined && FRAME_CONTENT_EVENTS.has(type)) msg.frames = undefined;

	// Diagnostics TTFB: stamp the first streamed content event of the run.
	// One-shot (clears runStartAt) so later deltas don't overwrite it.
	if (runStartAt !== null && (type === 'text' || type === 'thinking' || type === 'tool_call')) {
		const ttfbMs = Date.now() - runStartAt;
		runStartAt = null;
		msg.usage = { ...(msg.usage ?? { tokensIn: 0, tokensOut: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 }), ttfbMs };
		// Surface the thread in the nav AS SOON AS the run produces output — a
		// brand-new chat's user message is persisted by now (message_count ≥ 1),
		// but the nav list otherwise only refreshes at run END, so a new chat
		// stayed invisible (and its live run-status dot couldn't show) for the
		// whole first turn (2026-06-05). One-shot, so it's one extra
		// thread-list fetch per run.
		void loadThreads();
	}

	// The main agent's call streams content: the first content of a run marks where its call
	// began, and the first after a `turn_end` makes that end the start of the next call. A
	// child's tool calls are not the main agent's call.
	if (type === 'text' || type === 'thinking' || (type === 'tool_call' && !isChildEvent(data['subAgentId'], data['subAgent']))) {
		if (msg._callEnd) {
			msg._callStart = msg._callEnd;
			msg._callEnd = undefined;
		} else if (!msg._callStart) {
			msg._callStart = markCall(msg);
		}
	}

	switch (type) {
		case 'text': {
			const text = String(data['text'] ?? '');
			// Intercept raw API error responses leaked as text
			// Matches: "429 {...}" (status-prefixed) or '{"type":"error",...}' (raw JSON)
			if (/^\d{3}\s*\{.*"error"/i.test(text.trim()) || /^\{.*"type"\s*:\s*"error"/i.test(text.trim())) {
				chatErrorDetail = text;
				const statusMatch = text.trim().match(/^(\d{3})/);
				chatError = mapApiError(statusMatch ? parseInt(statusMatch[1]!, 10) : 0, text);
				if (messages[idx] && !messages[idx]!.content) messages.splice(idx, 1);
				break;
			}
			// Insert newline between text segments separated by tool calls
			if (msg.content && text && msg._toolSinceText) {
				if (!msg.content.endsWith('\n') && !msg.content.endsWith(' ')) {
					msg.content += '\n\n';
				}
			}
			msg.content += text;
			msg._toolSinceText = false;
			streamingActivity = 'writing';
			streamingToolName = null;
			streamingToolPhase = null;
			currentToolStartedAt = null;
			// Interleaved blocks: append to current text block or start new one
			msg.blocks = msg.blocks ?? [];
			const lastBlock = msg.blocks[msg.blocks.length - 1];
			if (lastBlock && lastBlock.type === 'text') {
				lastBlock.text += text;
			} else {
				msg.blocks.push({ type: 'text', text });
			}
			break;
		}
		case 'thinking': {
			const thinkingText = String(data['thinking'] ?? '');
			// An empty delta carries no reasoning — skip it so it can't push a
			// blank thinking block that persists invisibly in msg.blocks.
			if (thinkingText.length === 0) break;
			// Kept as a flat string for persistence + the legacy bottom pill
			// on threads saved before interleaved thinking blocks existed.
			msg.thinking = (msg.thinking ?? '') + thinkingText;
			// Interleaved blocks: append to the running thinking block or start
			// a new one so reasoning shows in chronological order between the
			// text and tool rows instead of collapsed into one trailing pill.
			msg.blocks = msg.blocks ?? [];
			const lastThinkBlock = msg.blocks[msg.blocks.length - 1];
			if (lastThinkBlock && lastThinkBlock.type === 'thinking') {
				lastThinkBlock.text += thinkingText;
				lastThinkBlock.done = false;
			} else {
				// A text segment that precedes thinking just became complete —
				// emit it so auto-speak can start without waiting for turn_end.
				if (lastThinkBlock && lastThinkBlock.type === 'text') {
					emitCompletedTextBlock(lastThinkBlock.text, `msg-${idx}-block-${msg.blocks.length - 1}`);
				}
				msg.blocks.push({ type: 'thinking', text: thinkingText, startedAt: Date.now() });
			}
			streamingActivity = 'thinking';
			streamingToolName = null;
			streamingToolPhase = null;
			currentToolStartedAt = null;
			break;
		}
		case 'thinking_done': {
			// A long tool input follows with no event of its own until it is whole, so the block says
			// itself that the model has stopped thinking.
			if (isChildEvent(data['subAgentId'], data['subAgent'])) break;
			const block = msg.blocks?.at(-1);
			if (block?.type === 'thinking') block.done = true;
			break;
		}
		case 'heartbeat':
			// Server keepalive carrying a real event so the SSE comment-line
			// keepalives don't have to suffice. lastEventAt was already bumped
			// at the top of handleSSEEvent — nothing else to do.
			break;
		case 'tool_call': {
			const toolName = String(data['name'] ?? '');
			const toolInput = data['input'];
			// suggest_follow_ups is an INVISIBLE tool: render nothing — no tool card, no context
			// flash, not pushed to toolCalls/blocks — and set no chips from it here. The chips come
			// only from the call the engine makes after the run, which arrives after `done` and is
			// read there (`drainLateFollowUps`); the engine filters that call. One during the run is
			// the turn's model calling a tool it was never offered: the engine refuses it, but the
			// event goes out first, with the model's input, past every filter. A child's call is
			// dropped the same way.
			if (toolName === 'suggest_follow_ups') break;
			// One function owns the routing so a child's call CANNOT land in the main
			// agent's list — see recordToolCall. It reports where the event went; the
			// streaming indicator follows, and a dropped event moves nothing.
			const where = recordToolCall(msg, data, (text, blockIndex) => {
				emitCompletedTextBlock(text, `msg-${idx}-block-${blockIndex}`);
			});
			if (where === 'dropped') break;
			// `_toolSinceText` splits the MAIN agent's prose into a new paragraph after
			// its own tool calls. A child's activity is not a break in the parent's
			// text flow, so it must not set the flag.
			if (where === 'parent') msg._toolSinceText = true;
			streamingActivity = 'tool';
			streamingToolName = toolName;
			streamingToolPhase = null;
			currentToolStartedAt = Date.now();
			// Skip sidebar update for tools whose dedicated stream event carries
			// richer live state. spawn_agent emits a separate 'spawn' event a
			// few ticks later with running/done counts; letting the tool_call
			// path set tool+spawn_agent first causes a visible flash to the
			// generic tool card before the spawn view takes over.
			// A child's tool must not steal the sidebar from the delegation panel the
			// user is following, so the Context switch is parent-only.
			if (where === 'parent' && toolName !== 'ask_user' && toolName !== 'ask_secret' && toolName !== 'spawn_agent') {
				setContext({ type: 'tool', toolName, toolInput, title: toolName });
			}
			break;
		}
		case 'tool_progress': {
			// A running tool emitted a sub-phase. Right now only `api_setup`
			// bootstrap (docs_url path) does this so the agent doesn't sit on
			// a static label for ~5–8s while the docs fetch + Haiku call run.
			// We don't gate on tool name here — any future tool that emits
			// progress events will just light up automatically.
			const tool = String(data['tool'] ?? '');
			const phase = String(data['phase'] ?? '');
			if (tool && phase) {
				streamingToolPhase = { tool, phase };
			}
			break;
		}
		case 'api_cost': {
			// Phase E: http_request emits one of these for every call against a
			// profiled API with a per_call cost. Stored per-message so we can
			// render the cost next to its tool_call block + roll up into the
			// thread footer's usage row.
			const profileId = String(data['profileId'] ?? '');
			const profileName = String(data['profileName'] ?? '');
			const endpoint = String(data['endpoint'] ?? '');
			const tool = String(data['tool'] ?? 'http_request');
			const costUsd = Number(data['costUsd'] ?? 0);
			if (!profileId || !Number.isFinite(costUsd) || costUsd < 0) break;
			const entry: ApiCallCost = { tool, profileId, profileName, endpoint, costUsd };
			msg.apiCalls = [...(msg.apiCalls ?? []), entry];
			// The footer's count and cost come with `done`, counted from the run's stored calls.
			break;
		}
		case 'tool_result': {
			// Routing again lives in one place: a child's result closes the CHILD's
			// call. The old code searched a single shared list, so a child's
			// `read_file` result closed the parent's still-running `read_file` — and a
			// delegation doing the same thing as its parent is the normal case.
			const { scope, call: tc } = recordToolResult(msg, data);
			if (scope !== 'dropped') persistChat();
			if (tc) {
				setContext({
					type: tc.name === 'write_file' ? 'file' : 'tool',
					toolName: tc.name,
					toolInput: tc.input,
					toolResult: tc.result,
					filePath: tc.name === 'write_file' ? String((tc.input as Record<string, unknown>)?.['path'] ?? '') : undefined,
					title: tc.name,
			});
			}
			streamingToolPhase = null;
			break;
		}
		case SPAWN_EVENT: {
			// Delegation started. Registers the batch, its children, and the block that
			// places the panel where the delegation happened — chronologically, not
			// pinned to whichever tool row came last.
			if (!recordSpawn(msg, data, Date.now())) break;
			streamingActivity = 'tool';
			streamingToolName = 'spawn_agent';
			currentToolStartedAt = Date.now();
			syncSpawnContext(msg);
			break;
		}
		case SPAWN_PROGRESS_EVENT: {
			applySpawnProgress(msg, data);
			syncSpawnContext(msg);
			// Re-arm the waiting label. `spawn_agent` emits the phase once when the
			// batch starts, but a child's tool calls are forwarded onto this same
			// stream, and the `tool_call` case overwrites `streamingToolName` and
			// nulls the phase. So on any child that uses tools the label was lost
			// seconds in and never came back, leaving the indicator stuck on whatever
			// the child's LAST tool was for the rest of a minutes-long wait. This
			// heartbeat runs every 5s while children are still running (and stops when
			// they finish), which makes it the only signal that can restore it. The
			// child's own tool activity still shows in between — that is real and
			// informative; what it must not do is outlive the tool it describes.
			streamingActivity = 'tool';
			streamingToolName = 'spawn_agent';
			streamingToolPhase = { tool: 'spawn_agent', phase: 'waiting' };
			break;
		}
		case SPAWN_CHILD_DONE_EVENT: {
			applyChildDone(msg, data);
			syncSpawnContext(msg);
			break;
		}
		case 'prompt':
			pendingTestQuestion = null;
			if (!pendingPermission) runPromptCount++;
			pendingPermission = {
				question: String(data['question'] ?? ''),
				segments: parsePromptSegments(data['segments']),
				...promptLineOf(data),
				options: data['options'] as string[] | undefined,
				...promptClock(data),
				promptId: data['promptId'] as string | undefined,
				multiSelect: data['multi_select'] === true,
				origin: originFromEvent(data),
				...(isConsentKind(data['consent']) ? { consent: data['consent'] } : {}),
				...(isConsentAction(data['consentAction']) ? { consentAction: data['consentAction'] } : {}),
				...(data['consentLanguage'] === 'de' || data['consentLanguage'] === 'en' ? { consentLanguage: data['consentLanguage'] } : {}),
				...consentDoorOf(data),
			};
			break;
		case 'prompt_tabs': {
			const questions = Array.isArray(data['questions']) ? (data['questions'] as TabsPromptQuestion[]) : [];
			const promptId = typeof data['promptId'] === 'string' ? data['promptId'] : '';
			if (!promptId || questions.length === 0) break; // malformed, ignore
			pendingTestQuestion = null;
			if (!pendingTabsPrompt) runPromptCount++;
			pendingTabsPrompt = {
				promptId,
				questions,
				...promptClock(data),
				origin: originFromEvent(data),
			};
			break;
		}
		case 'prompt_error': {
			// Server aborted/expired a pending prompt (SSE disconnect without reconnect,
			// session abort, etc). Clear local state so the UI doesn't leave a dead form.
			const promptId = typeof data['promptId'] === 'string' ? data['promptId'] : '';
			if (pendingPermission?.promptId === promptId) pendingPermission = null;
			if (pendingTabsPrompt?.promptId === promptId) pendingTabsPrompt = null;
			if (pendingSecretPrompt?.promptId === promptId) pendingSecretPrompt = null;
			if (pendingMailConnect?.promptId === promptId) pendingMailConnect = null;
			if (pendingTestQuestion?.promptId === promptId) pendingTestQuestion = null;
			break;
		}
		case 'secret_prompt':
			// The same prompt again (a re-attach replays the run's events): the card stays as it is,
			// with what the user has typed into it.
			if (sameOpenPrompt(pendingSecretPrompt?.promptId, data['promptId'])) break;
			pendingTestQuestion = null;
			if (!pendingSecretPrompt) runPromptCount++;
			pendingSecretPrompt = {
				name: String(data['name'] ?? ''),
				prompt: String(data['prompt'] ?? ''),
				keyType: data['key_type'] as string | undefined,
				promptId: data['promptId'] as string | undefined,
				origin: originFromEvent(data),
			};
			// Reset UI state for fresh prompt (handles retry after cancel)
			secretPromptGeneration++;
			break;
		case 'mail_connect_prompt':
			if (sameOpenPrompt(pendingMailConnect?.promptId, data['promptId'])) break;
			pendingTestQuestion = null;
			if (!pendingMailConnect) runPromptCount++;
			pendingMailConnect = {
				promptId: data['promptId'] as string | undefined,
				id: String(data['id'] ?? ''),
				displayName: String(data['displayName'] ?? ''),
				address: String(data['address'] ?? ''),
				preset: String(data['preset'] ?? ''),
				type: String(data['type'] ?? 'personal'),
				imap: data['imap'] as MailConnectServerView,
				smtp: data['smtp'] as MailConnectServerView,
				appPasswordUrl: data['appPasswordUrl'] as string | undefined,
				requires2FA: data['requires2FA'] as boolean | undefined,
				origin: originFromEvent(data),
			};
			mailConnectGeneration++;
			break;
		case 'turn_end': {
			retryStatus = null;
			if (msg._callEnd) msg._callStart = msg._callEnd;
			msg._callEnd = markCall(msg);
			// Recovery for a dropped/late `tool_result` event: if the agent has
			// finished its turn the engine MUST have received every tool's
			// result server-side (otherwise the model couldn't have produced
			// its final reply). Anything still flagged `running` here is a
			// UI-side ghost — leaving it spinning forever after the answer is
			// already on screen is the bug the owner reported on 2026-05-15
			// (api_setup ✓ visible but inner http_request still spinning).
			//
			// Index-drift invariant: `msg` was resolved at the top of
			// handleSSEEvent for THIS event's run; the backend serialises
			// turn_end strictly after every tool_result for the same run and
			// never interleaves a later run's events into this stream, so
			// `msg` is always the right turn's message here. If the SSE
			// stream's ordering ever weakens, flip the iteration to a
			// run-id / message-id lookup.
			//
			// ...except for ONE stop_reason, and the premise above is exactly
			// where it breaks. `turn_end` is emitted from the model stream the
			// moment a stop_reason arrives (`core/src/core/stream.ts`), and
			// `stop_reason: 'tool_use'` means the opposite of "turn finished":
			// the agent dispatches the tools AFTERWARDS
			// (`core/src/core/agent.ts`, `if (response.stop_reason ===
			// 'tool_use')`). So on that one reason the results provably have
			// NOT arrived, and flipping here paints a green ✓ on a tool that
			// is still running — worst on `ask_user`, which is not slow but
			// parked on a human, so the check mark says "answered" over a
			// question nobody has seen. Observed 2026-09-06 on a prod thread.
			//
			// The 05-15 ghost-cleanup this block exists for lives on every
			// OTHER stop_reason (`end_turn`, `max_tokens`, `stop_sequence`),
			// where the turn really is over and anything still spinning really
			// is a dropped `tool_result`.
			const turnStop = typeof data['stop_reason'] === 'string' ? data['stop_reason'] : undefined;
			if (turnEndSettlesTools(turnStop)) settleRunningToolCalls(msg);
			// Same signal, the other consequence: tools are about to run, so one
			// of them may park on a human whose `prompt` event never arrives.
			if (turnStop === 'tool_use') scheduleLostPromptRecheck();
			// Use actual model from this turn (may differ from session default due to Haiku downgrade)
			const turnModel = typeof data['model'] === 'string' ? data['model'] : sessionModel;
			if (turnModel && turnModel !== sessionModel) sessionModel = turnModel;
			const usage = data['usage'] as Record<string, number> | undefined;
			if (usage) {
				const baseTok = usage['input_tokens'] ?? 0;
				const cacheRead = usage['cache_read_input_tokens'] ?? 0;
				const cacheWrite = usage['cache_creation_input_tokens'] ?? 0;
				const inTok = baseTok + cacheWrite + cacheRead;
				const outTok = usage['output_tokens'] ?? 0;
				const costUsd = estimateCost(turnModel, {
					input_tokens: baseTok,
					output_tokens: outTok,
					cache_creation_input_tokens: cacheWrite,
					cache_read_input_tokens: cacheRead,
				});
				const prev = msg.usage;
				// stop_reason / iterations feed the opt-in diagnostics panel.
				const turnStop = typeof data['stop_reason'] === 'string' ? data['stop_reason'] : prev?.stopReason;
				const turnIters = typeof usage['iterations'] === 'number' ? usage['iterations'] : prev?.iterations;
				msg.usage = {
					tokensIn: (prev?.tokensIn ?? 0) + inTok,
					tokensOut: (prev?.tokensOut ?? 0) + outTok,
					cacheRead: (prev?.cacheRead ?? 0) + cacheRead,
					cacheWrite: (prev?.cacheWrite ?? 0) + cacheWrite,
					costUsd: (prev?.costUsd ?? 0) + costUsd,
					// Surface the actual dispatched model (e.g. mistral-large-2512
					// vs mistral-small-2603 after auto-downgrade) so the UI can
					// show it next to the cost. Last-write-wins on multi-turn
					// runs — typically only the final turn's model is shown.
					...(turnModel ? { model: turnModel } : prev?.model ? { model: prev.model } : {}),
					// Carry live-only fields the per-turn REPLACE would otherwise drop:
					// the client-measured TTFB (set on the first content delta) + diagnostics signals.
					...(prev?.ttfbMs !== undefined ? { ttfbMs: prev.ttfbMs } : {}),
					...(turnStop !== undefined ? { stopReason: turnStop } : {}),
					...(turnIters !== undefined ? { iterations: turnIters } : {}),
					// Sub-agent spend is written by the terminal `done` frame, so today
					// no turn_end can follow it and this carry is inert. It is here
					// because this rebuild is an explicit allowlist: anything not named
					// is dropped, and "the events happen to arrive in this order" is a
					// weaker guarantee than naming the field.
					...(prev?.spawnCostUsd !== undefined ? { spawnCostUsd: prev.spawnCostUsd } : {}),
					// Likewise the third-party API calls, which only `done` writes.
					...(prev?.apiCalls !== undefined
						? { apiCalls: prev.apiCalls, apiCostUsd: prev.apiCostUsd, apiCostEstimated: prev.apiCostEstimated, apiCallsUnpriced: prev.apiCallsUnpriced }
						: {}),
				};
				// Context budget is owned solely by the engine `context_budget`
				// event (exact API usage). turn_end no longer writes it — the old
				// path summed cache-reads across sub-calls and only ratcheted up,
				// producing the >100% readouts and a figure that never fell.
			}
			// Final text block: if the assistant ended on text (no trailing tool
			// call), emit it now so auto-speak picks up the closing paragraph.
			// Tool-call paths already emitted earlier; this only fires for the
			// last block of the turn.
			if (msg.blocks && msg.blocks.length > 0) {
				const lastBlock = msg.blocks[msg.blocks.length - 1];
				if (lastBlock && lastBlock.type === 'text') {
					emitCompletedTextBlock(lastBlock.text, `msg-${idx}-block-${msg.blocks.length - 1}-final`);
				}
			}
			break;
		}
		case 'context_budget': {
			const total = data['totalTokens'] as number | undefined;
			const max = data['maxTokens'] as number | undefined;
			const pct = data['usagePercent'] as number | undefined;
			const budgetPct = data['budgetPercent'] as number | undefined;
			if ((total !== null && total !== undefined) && (max !== null && max !== undefined) && (pct !== null && pct !== undefined)) {
				contextBudget = {
					totalTokens: total,
					maxTokens: max,
					usagePercent: pct,
					...((budgetPct !== null && budgetPct !== undefined) ? { budgetPercent: budgetPct } : {}),
				};
				if (max) contextWindow = max;
			}
			break;
		}
		case 'pipeline_start': {
			const steps = (data['steps'] as Array<{ id: string; task: string; inputFrom?: string[] }>) ?? [];
			const run: PipelineInfo = {
				pipelineId: String(data['pipelineId'] ?? ''),
				name: String(data['name'] ?? ''),
				steps: steps.map(s => ({
					id: String(s.id),
					task: String(s.task),
					inputFrom: s.inputFrom,
					status: 'pending' as const,
				})),
			};
			// Read back after it is set: the assignment itself gives the plain array, whose changes nobody sees.
			if (!msg.pipelines) msg.pipelines = [];
			const runs = msg.pipelines;
			const at = runs.findIndex(p => p.pipelineId === run.pipelineId);
			if (at >= 0) runs[at] = run; else runs.push(run);
			// `elapsed` is set where the run did not start just now: a re-attach opens with it.
			const elapsed = data['elapsed'];
			runStartedAt = Date.now() - (typeof elapsed === 'number' ? elapsed * 1000 : 0);
			if (typeof elapsed !== 'number') runPromptCount = 0;
			break;
		}
		case 'pipeline_progress': {
			// Only a run whose start is known has a card, and the event names it: without a run (the
			// cost estimate before one) there is nothing to show.
			const step = msg.pipelines?.find(p => p.pipelineId === data['pipelineId'])?.steps.find(s => s.id === data['stepId']);
			if (!step) break;
			const rawStatus = String(data['status'] ?? '');
			const elapsed = data['elapsed'];
			if (rawStatus === 'started') {
				// Engine sends 'started', UI uses 'running'. Repeated as a heartbeat, with the time so far.
				if (typeof elapsed === 'number') step.startedAt = Date.now() - elapsed * 1000;
				else if (step.status !== 'running') step.startedAt = Date.now();
				step.status = 'running';
			} else {
				step.status = rawStatus as PipelineStepInfo['status'];
			}
			if (typeof data['durationMs'] === 'number') step.durationMs = data['durationMs'];
			// Per-step result summary (orchestrated onStepComplete hook).
			if (typeof data['summary'] === 'string' && data['summary']) step.summary = data['summary'];
			break;
		}
		case 'warning': {
			// Engine-init warnings (e.g. thinking-flag dropped on Mistral) — surface as toast.
			// Code-based dispatch lets us i18n the title/body; modelId is interpolated text-safe
			// (Svelte default-escapes via `{...}`, addToast takes a plain string).
			const code = String(data['code'] ?? '');
			// Defensive cap on modelId: server-controlled enum today, but slice prevents
			// a future leak/spam scenario from rendering megabyte strings in the toast UI.
			const modelId = String(data['modelId'] ?? 'unknown').slice(0, 64);
			if (code === 'thinking_not_supported_on_model') {
				// addToast accepts 'success' | 'error' | 'info'; use 'info' for soft
				// degrades (thinking silently dropped). 'error' would be misleading —
				// the call still works, just without reasoning.
				addToast(
					t('chat.warning.thinking_disabled.body').replace('{model}', modelId),
					'info',
					8000,
				);
			} else if (code === 'run_blocked' && data['reason'] === 'hold_exhausted') {
				// Refused because nothing of the AI budget is free for this run (another task may hold
				// it). Shown as a note in the owner's language; the engine's own sentence is the note's
				// detail line, and `done` does not render it a second time as the reply.
				const detail = String(data['detail'] ?? '').slice(0, 300);
				msg.note = { code: 'hold_exhausted', ...(detail ? { detail } : {}) };
			} else if (code === 'run_blocked') {
				// A run the engine fail-closed before the LLM (stale managed-credit
				// status, budget reached). 'info' not 'error' — it's transient and
				// recoverable. Raised at `done`, which says whether the chat's note carries the
				// reason: then the toast only points there.
				blockedToastDetail.set(msg, String(data['detail'] ?? ''));
			}
			break;
		}
		case 'done': {
			// Last stop for a tool call the stream never resolved. `turn_end` no
			// longer settles on `stop_reason: 'tool_use'` (the tools run after it),
			// which leaves the genuinely unresolved ones to be cleared here — and
			// there are real paths that produce a `tool_result` WITHOUT emitting
			// one: an excluded or unknown tool, a denied permission, an unresolved
			// secret, a failed schema validation, a rejected dispatch, the parallel
			// cap. Before, `turn_end` swept those up as a side effect. Without a
			// sweep at the end of the RUN, a spinner would turn forever — and it is
			// persisted, so a reload would not clear it either.
			settleRunningToolCalls(msg);
			// Engine echoes the authoritative per-run total on the `done` event via
			// `session.getLastRunUsage()` — the same value persisted to RunHistory
			// (`cost_usd`) and surfaced in `/api/history/cost/daily`. Adopt it as
			// the single source of truth for the footer.
			//
			// `mergeDoneUsage` REPLACES (not adds) any `turn_end`-accumulated total
			// because multi-turn agent loops (api_setup, web_research, plan_task,
			// spawn) fire one `turn_end` per LLM call in the loop, and the UI used
			// to sum them while the engine reports a single per-run cumulative
			// figure. The accumulation showed 3-6× actual cost — a credibility
			// bug at HN-launch. The third-party API calls (DataForSEO etc.) come with
			// it, counted by the engine from the run's stored calls.
			const merged = mergeDoneUsage(msg.usage, data['usage']);
			if (merged) msg.usage = merged;
			// Read by the engine after the run's text: whether its documents may show in a frame.
			const frames = readFrames(data['frames']);
			if (frames !== undefined) msg.frames = frames;
			// The run moved this contained chat to its floor tier and wrote the line that says so: shown
			// under the answer now, as a reload shows it, instead of only after a reload.
			if (data['floorNote'] === true) msg.floorNote = true;
			// Silent-turn guard (2026-05-29): a run that the engine
			// fail-closes BEFORE the LLM (stale managed-credit status, budget
			// reached, content-policy block) never streams a text/tool block —
			// it returns a short reason string that the HTTP API forwards as
			// `done.result`. Without this, `done` only merged usage and the
			// user saw total silence ("null Mitteilung"). Render the trailing
			// result whenever nothing was streamed so the block reason is
			// visible. A NORMAL run already streamed its text into msg.content,
			// so the `!msg.content` guard prevents a duplicate render.
			const streamedText = msg.blocks?.some(b => b.type === 'text' && b.text) ?? false;
			const result = typeof data['result'] === 'string' ? data['result'] : '';
			let blockNoteShown = false;
			if (!msg.content && !streamedText && result.trim() && msg.note?.code !== 'hold_exhausted') {
				msg.content = result;
				// The engine says when the result is its own sentence, not the model's (`notice`):
				// shown as the note a reload shows, without the AI mark. Anything else stays text.
				const notice = engineNotice(data['notice']);
				msg.blocks = [notice === undefined
					? { type: 'text', text: result }
					: noticeBlock(notice, result, parseBudgetNoteRef(data['budget']))];
				if (notice === 'run_blocked') {
					learnBudgetAudience();
					blockNoteShown = true;
				}
			}
			// The toast of a blocked run: a pointer to the note when the note says why, else the reason.
			raiseBlockedToast(msg, blockNoteShown);
			// Budget threshold check — usage dashboard Phase 4. Dynamic import
			// keeps the alerts code out of the initial chat-store bundle for
			// cases where the user never completes a run. Fire-and-forget:
			// the alert is supplemental and must never interact with the run
			// lifecycle on failure.
			import('./usage-alerts.svelte.js')
				.then(m => m.checkUsageThreshold())
				.catch(() => { /* ignore — alerting is best-effort */ });
			break;
		}
		case 'retry': {
			const attempt = data['attempt'] as number;
			const maxAttempts = data['maxAttempts'] as number;
			retryStatus = { attempt, maxAttempts };
			// The call that failed is sent again: what it streamed is taken back out, so the
			// answer does not show twice. The engine says whether the failed call had sent its
			// own `turn_end` (`afterTurnEnd`): then the last end seen is that call's, and its
			// start is `_callStart`. Otherwise a `turn_end` not yet followed by content was the
			// previous call's, and the failed call, which streamed nothing, began there.
			const start = data['afterTurnEnd'] === true ? msg._callStart : (msg._callEnd ?? msg._callStart);
			if (start) trimToMark(msg, start);
			msg._callStart = start ?? markCall(msg);
			msg._callEnd = undefined;
			break;
		}
		case 'error': {
			// The engine recovered and the turn goes on (see `isRecoveredError`), so
			// none of what follows applies: no failure banner or toast over a turn
			// that may still answer, the stream stays live, running tool calls keep
			// running, and `done` or the server probe settles it like any other turn.
			if (isRecoveredError(data)) break;
			retryStatus = null;
			// Same reasoning as `done`: the run is over, so nothing is still running.
			settleRunningToolCalls(msg);
			// Agent sends { message: '...' }, http-api catch sends { error: '...' }
			// Upstream LLM provider errors (e.g. Mistral 401 unauthorized) arrive here
			// once the SSE stream is open — without explicit UI surfacing the user
			// previously saw their own bubble and then nothing (silent fail).
			const rawErr = String(data['error'] ?? data['message'] ?? 'Unknown error');
			const errCode = typeof data['code'] === 'string' ? data['code'] : undefined;
			chatErrorDetail = rawErr;
			chatError = mapApiError(0, rawErr, errCode);
			// Stop the spinner so a stale `streamingActivity` indicator doesn't
			// keep ticking after the engine has already emitted the failure event.
			// The outer finally block also clears these once the SSE stream closes,
			// but the engine sometimes keeps the stream open briefly after `error`
			// (heartbeat trailing), and we want the UI to react immediately.
			endStreaming();
			streamingActivity = 'idle';
			streamingToolName = null;
			streamingToolPhase = null;
			currentToolStartedAt = null;
			// Toast notification — surfaces the failure even when the user has
			// scrolled the chat error banner off-screen (mobile + long threads).
			// Truncate the raw upstream string so a paragraph-long stack from a
			// noisy provider doesn't blow up the toast layout.
			// A failure the engine names by code is worded in the banner; the toast then only
			// says that the reply failed, and the raw text stays in the detail.
			const detailSnippet = rawErr.length > 140 ? `${rawErr.slice(0, 140)}…` : rawErr;
			addToast(errCode === STREAM_INCOMPLETE_CODE
				? `${t('chat.error_toast_prefix')}.`
				: `${t('chat.error_toast_prefix')}: ${detailSnippet}`, 'error', 8000);
			// Remove empty assistant message and mark user message as failed —
			// UNLESS the caller owns that decision. The engine emits `error` both
			// for a dead turn and for an incident it recovers from (see the
			// `sawErrorEvent` declaration), and marking the user's message failed
			// here is what offered "tap to retry" on a run that was still executing
			// and being billed. `_executeRun` defers this and asks the server.
			if (!opts?.deferErrorDisposition) {
				if (messages[idx] && !messages[idx]!.content) messages.splice(idx, 1);
				if (messages[userIdx]) messages[userIdx]!.failed = true;
			}
			break;
		}
		case 'changeset_ready':
			void fetchChangeset();
			break;
		case 'compaction_offer': {
			// Engine reached the prepare threshold — surface a calm offer (banner
			// button + one-time agent suggestion). Not a forced action.
			compactionOffer = (data['usagePercent'] as number | undefined) ?? null;
			break;
		}
		case 'context_compacted': {
			const prevPct = data['previousUsagePercent'] as number | undefined;
			contextBudget = null;
			compactionOffer = null;
			// Persistent inline marker in the transcript — a 5s toast alone
			// left users unsure whether compaction had lost their context.
			messages.push({ role: 'assistant', content: '', compactionNote: {
				previousPercent: prevPct ?? 0,
				...(typeof data['occupancyBefore'] === 'number' ? { occupancyBefore: data['occupancyBefore'] } : {}),
				...(typeof data['occupancyAfter'] === 'number' ? { occupancyAfter: data['occupancyAfter'] } : {}),
			} });
			addToast(t('context.compacted').replace('{pct}', String(prevPct ?? '?')), 'info', 5000);
			break;
		}
		case 'knowledge_write': {
			// DK-UX: a durable-knowledge write happened this turn. Batch onto the assistant
			// message as an inline chip (trusted → "gemerkt · rückgängig"; untrusted →
			// keep/discard review). Client-side only: persisted with the transcript in
			// localStorage and carried across transcript adoption, but never re-injected
			// into model context — the untrusted wording is shown to the person (that is
			// the chip's purpose), not to the model.
			// Projection + dedup (Tier-2 replay) is pure — see `projectKnowledgeWrite`. Only
			// materialise the array when there is a chip to push, so a malformed (no-id) or
			// duplicate event leaves the message exactly as it was.
			// Dedup against the WHOLE transcript, not just this message: after an adoption
			// anchored a carried chip elsewhere (the reprojection fallback), a Tier-2
			// replay of the same id would otherwise re-add it here as a second,
			// unresolved-looking chip.
			// `msg` is included explicitly in case it is not yet part of `messages`
			// (duplicates in the existing-list are harmless — the check is a `.some`).
			const chip = projectKnowledgeWrite(
				[...allKnowledgeWrites(messages), ...(msg.knowledgeWrites ?? [])], data);
			if (chip) addKnowledgeChips(msg, [chip]);
			// A write queued for review in this turn waits here too: the line under the chat
			// asks the server again rather than adding one, so the count stays the server's.
			if (chip?.status === 'pending_review') void refreshThreadPendingCount();
			break;
		}
		case 'allowed_target': {
			// A search listed it or a read opened it during this run: the answer may link to it.
			// Only into the set of the chat the run belongs to: a stream still read after the owner opened
			// another chat (a reattached run, a new chat) must not make its targets links there.
			if (opts?.threadId === undefined || opts.threadId !== sessionId) break;
			const key = typeof data['address'] === 'string' ? targetKey(data['address']) : null;
			if (key !== null && !allowedTargets.has(key)) setAllowedTargets(new Set([...allowedTargets, key]));
			break;
		}
		case 'bulk_run_planned': {
			// bulk_plan recorded a run: the answer gets the button that opens its page. Only an id in
			// the ledger's form is taken (`plannedBulkRunId`), so nothing else reaches the address.
			const runId = plannedBulkRunId(data);
			if (runId !== null) msg.plannedBulkRunId = runId;
			break;
		}
	}
}

export async function replyPermission(answer: string): Promise<void> {
	if (!sessionId) return;
	const promptId = pendingPermission?.promptId;
	// A consent card's answer is a click; as text in the message field it would approve nothing.
	const consent = pendingPermission?.consent;
	const draftable = isConsentCard(consent) && !consentTakesText(consent) ? null : answer;
	pendingPermission = null;
	// The prompt is gone from the screen either way; an answer that did not arrive is said aloud.
	const sid = sessionId;
	// Without the question's id the answer is not sent: the server would take it for whatever
	// question is open by then, so the open one is brought back to be answered by name.
	if (!promptId) { await reportReply(sid, 'id_required', null); return; }
	const outcome = await postReplyWithRetry(`${getApiBase()}/sessions/${sid}/reply`, { answer, promptId });
	// Answered before, from another tab or device: the view shows the key that was recorded.
	if (typeof outcome === 'object' && 'recorded' in outcome) {
		if (sessionId === sid && outcome.recorded !== answer) recordedAnswerShown?.(promptId, outcome.recorded);
		return;
	}
	await reportReply(sid, outcome, draftable);
}

/** Shows the key the engine recorded for the question `promptId`, when it is not the one clicked. */
type RecordedAnswerShown = (promptId: string, recorded: string) => void;
let recordedAnswerShown: RecordedAnswerShown | null = null;

/** The chat view shows a recorded answer in place of its click; the returned function takes that back. */
export function registerRecordedAnswer(fn: RecordedAnswerShown): () => void {
	recordedAnswerShown = fn;
	return () => { if (recordedAnswerShown === fn) recordedAnswerShown = null; };
}

/** One-shot reply for a multi-question tabs prompt. Answers are ordered to
 * match the questions. '__dismissed__' is the canonical per-question skip. */
export async function replyPermissionTabs(answers: string[]): Promise<void> {
	if (!sessionId) return;
	const promptId = pendingTabsPrompt?.promptId;
	if (!promptId) return;
	pendingTabsPrompt = null;
	const sid = sessionId;
	// Several answers are no single text for the message field: no draft here.
	await reportReply(sid, await postReplyWithRetry(`${getApiBase()}/sessions/${sid}/reply-tabs`, { promptId, answers }), null);
}

/**
 * What the user hears about an answer once its card is gone. An answer that did not arrive is a
 * toast. One that arrived at a closed question was not used, and nothing else would tell them:
 * it stands where the chat's other errors stand until the next message is sent — in the thread
 * that asked only, and never over another error, which says more than this sentence does. A
 * stale (404) or refused (409) answer stays silent; the question it named has no card left.
 *
 * The sentence says why the question was closed and what to do instead (ux U-113); where writing
 * the answer again is the way, `answer` goes back into the message field if that is empty, and
 * the sentence says so only then.
 */
async function reportReply(sid: string, outcome: ReplyOutcome, answer: string | null): Promise<void> {
	if (outcome === 'lost') { addToast(t('chat.error_connection'), 'error', 6000); return; }
	if (outcome === 'key_refused') {
		// Not stored: the question is still open, so its card comes back. A typed answer goes back
		// into the message field (the field a free answer is typed in), in memory only; the answer
		// the view showed above the card is taken down.
		if (sessionId !== sid) return;
		keyRefusalReset?.();
		await checkPendingPrompt();
		const returned = answer !== null && composerDraft !== null && composerDraft(answer);
		chatError = t(returned ? 'chat.mandate_key_input_returned' : 'chat.mandate_key_input');
		chatErrorDetail = null;
		return;
	}
	if (outcome === 'door_unsaved' || outcome === 'door_owner_only') {
		// Nothing was answered: the door question comes back to be answered again.
		if (sessionId !== sid) return;
		await checkPendingPrompt();
		if (sessionId !== sid) return;
		chatError = t(outcome === 'door_unsaved' ? 'chat.allow_door_unsaved' : 'chat.allow_door_owner_only');
		chatErrorDetail = null;
		return;
	}
	if (outcome === 'consent_unrecognised') {
		if (sessionId !== sid) return;
		chatError = t('chat.consent_unrecognised');
		chatErrorDetail = null;
		return;
	}
	if (outcome === 'id_required') {
		// Nothing was answered. The open question comes back with its id, to be answered again on
		// purpose: sending the same answer to it unasked could approve what the person never saw.
		if (sessionId !== sid) return;
		let saidNoneOpen = false;
		await checkPendingPrompt((nothingOpen) => { saidNoneOpen = nothingOpen; });
		if (sessionId !== sid) return;
		// The answer does not go back into the message field: which question is open now is not
		// known to match the one answered (a mail to send, say), and one keystroke would answer it.
		// "Nothing is open" only when the server said so; a failed check says nothing either way.
		const none = saidNoneOpen;
		chatError = t(none ? 'chat.reply_needs_question_none' : 'chat.reply_needs_question');
		chatErrorDetail = null;
		unmatchedAnswerCount++;
		return;
	}
	// An answer recorded before (`replyPermission` shows it) is settled as well.
	if (outcome === 'settled' || 'recorded' in outcome || sessionId !== sid) return;
	if (chatError !== null && chatError !== closedReplySentence) return;
	// Who reads it decides the way out where only the owner can act. Unknown reads as the owner,
	// as on the settings pages; the server is the boundary either way.
	await loadSettingsViewer();
	if (sessionId !== sid || (chatError !== null && chatError !== closedReplySentence)) return;
	const reader = isMandateSession() ? 'mandate' : 'owner';
	const draft = answer !== null && closedDraftAllowed(outcome.closed, reader) ? draftOfAnswer(answer) : null;
	const placed = draft !== null && composerDraft !== null && composerDraft(draft);
	chatError = closedReplySentence = t(closedSentenceKey(outcome.closed, reader)) + (placed ? t('chat.prompt_closed.draft') : '');
	chatErrorDetail = null;
}

/** Puts a draft into the chat's message field when it is empty, and says whether it did. */
type ComposerDraft = (text: string) => boolean;
let composerDraft: ComposerDraft | null = null;

/** The chat view lends its message field for a lost answer; the returned function takes it back. */
export function registerComposerDraft(fn: ComposerDraft): () => void {
	composerDraft = fn;
	return () => { if (composerDraft === fn) composerDraft = null; };
}
/** The chat view takes down what it shows of an answer the server refused as carrying a key. */
let keyRefusalReset: (() => void) | null = null;
export function registerKeyRefusalReset(fn: () => void): () => void {
	keyRefusalReset = fn;
	return () => { if (keyRefusalReset === fn) keyRefusalReset = null; };
}
/** The sentence `reportReply` last put up, so a queued message takes down that one and no other error. */
let closedReplySentence: string | null = null;

/** Optionally persist partial answers so a mid-batch reconnect restores
 * progress. Best-effort — failure does not surface to the user. */
export async function postTabProgress(promptId: string, partial: (string | null)[]): Promise<void> {
	if (!sessionId) return;
	try {
		await fetch(`${getApiBase()}/sessions/${sessionId}/tab-progress`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ promptId, partial }),
		});
	} catch { /* best-effort */ }
}

/** How a reply ended: `lost` when the server could not be reached or failed twice, `closed` when
 *  it answered 410 (a closed question, with the reason the server gave, or null), `key_refused`
 *  when it refused the answer as carrying a key (422 `mandate_key_input`), and `settled` for
 *  every other final word except `id_required`: the answer went without the question's id
 *  (409 `prompt_id_required`), so nothing was answered; `consent_unrecognised` when the answer
 *  resolved an engine confirmation but was none of its keys, so the gate refused. */
type ReplyOutcome = 'settled' | 'lost' | 'key_refused' | 'id_required' | 'consent_unrecognised' | 'door_unsaved' | 'door_owner_only' | { readonly closed: ClosedCode | null } | { readonly recorded: string };

/** The door a door question names, from a prompt event or `/pending-prompt`; nothing for any other. */
function consentDoorOf(data: Record<string, unknown>): { consentDoor?: ConsentDoor } {
	const door = data['consentDoor'];
	return data['consent'] === 'guard-door' && isConsentDoor(door) ? { consentDoor: { host: door.host, door: door.door, name: door.name } } : {};
}

/** POST a reply with a single retry on a network error or 5xx. The server is idempotent for
 *  repeat promptIds (returns 200 with `idempotent: true`), so retrying is safe. Never rejects. */
async function postReplyWithRetry(url: string, body: Record<string, unknown>): Promise<ReplyOutcome> {
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			const res = await fetch(url, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(body),
			});
			if (res.status === 410) {
				let code: unknown;
				try { code = ((await res.json()) as { code?: unknown } | null)?.code; } catch { /* no body: no reason given */ }
				return { closed: closedCodeOf(code) };
			}
			// An answer read as carrying a key in a mandate's chat: not stored, the question stays open.
			if (res.status === 422) {
				let detail: string | null = null;
				try { detail = await res.text(); } catch { /* no body */ }
				if (isKeyInputRefusal(422, detail)) return 'key_refused';
			}
			// Sent without the question's id: nothing was answered, the open question waits.
			if (res.status === 409) {
				let code: unknown;
				try { code = ((await res.clone().json()) as { code?: unknown } | null)?.code; } catch { /* no body */ }
				if (code === 'prompt_id_required') return 'id_required';
			}
			// The yes that treats a door like other writes, not stored (or not taken from this page):
			// nothing was answered, the question stays open. Not sent again on its own.
			if (res.status === 503 || res.status === 403) {
				let code: unknown;
				try { code = ((await res.clone().json()) as { code?: unknown } | null)?.code; } catch { /* no body */ }
				if (code === CONSENT_DOOR_UNSAVED) return 'door_unsaved';
				// This session can never give that yes: said as such, not as a save to retry.
				if (code === 'owner_session_only') return 'door_owner_only';
			}
			// 5xx → retry once
			if (res.status >= 500) {
				if (attempt === 0) {
					await new Promise(r => setTimeout(r, 500));
					continue;
				}
				return 'lost';
			}
			// An answer to one of the engine's confirmations that is none of its keys: recorded as a
			// refusal, and said to the person, never a silent "no".
			if (res.ok) {
				const body = await res.json().then((b: unknown) => (b !== null && typeof b === 'object' ? b as { refused?: unknown; idempotent?: unknown; recorded?: unknown } : null), () => null); /* no body: nothing to read */
				if (body?.refused === CONSENT_UNRECOGNISED) return 'consent_unrecognised';
				// Answered before: the key the engine recorded, which is what was decided.
				if (body?.idempotent === true && typeof body.recorded === 'string') return { recorded: body.recorded };
			}
			// 2xx and the other final answers (404 stale, 409 refused, 400) are all "done".
			return 'settled';
		} catch {
			if (attempt === 0) {
				await new Promise(r => setTimeout(r, 500));
				continue;
			}
			return 'lost';
		}
	}
	return 'lost';
}

/** Result of a vault write attempt — distinguishes the failure modes
 *  so the agent can react correctly. Mirrors `SecretOutcome` on the engine
 *  side (core/src/types/agent.ts), except that a built-in provider's client secret is told
 *  apart from a retired one here, for the toast; both report `preset_client_secret` to the engine.
 *  See PRD/feedback 2026-05-18 for why a plain boolean wasn't enough. */
export type SecretSubmitResult = 'saved' | 'managed_blocked' | 'preset_client' | 'retired_preset_client' | 'vault_error';

/** The outcome the engine is told for a submit result (`SecretOutcome`). */
function secretOutcomeWire(result: SecretSubmitResult): 'saved' | 'managed_blocked' | 'preset_client_secret' | 'vault_error' {
	return result === 'preset_client' || result === 'retired_preset_client' ? 'preset_client_secret' : result;
}

/** The toast the secret card shows for a submit result: the i18n key, its kind and how long it stays. */
export function secretSubmitToast(result: SecretSubmitResult): { key: string; type: 'success' | 'error'; ms: number } {
	switch (result) {
		case 'saved': return { key: 'chat.secret_saved', type: 'success', ms: 3000 };
		case 'managed_blocked': return { key: 'chat.secret_managed_blocked', type: 'error', ms: 7000 };
		case 'preset_client': return { key: 'secrets.preset_client_use_form', type: 'error', ms: 7000 };
		case 'retired_preset_client': return { key: 'secrets.retired_preset_client', type: 'error', ms: 7000 };
		case 'vault_error': return { key: 'chat.secret_vault_error', type: 'error', ms: 5000 };
	}
}

/** Vault PUT timeout — if the server doesn't respond within this window we
 *  surface a vault_error to the engine so the user can retry. Without it a
 *  hung connection silently parks the prompt + pendingSecretPrompt=null
 *  state, blocking any further submission. 30 s matches typical proxy idle
 *  timeouts and is generous for a single PUT. */
const SECRET_PUT_TIMEOUT_MS = 30_000;

/** Whether the card on screen is still the one an answer was submitted from: the same object,
 *  or the same question put back on screen by a resume while the answer was saved. */
function isSameCard(current: { promptId?: string | undefined } | null, submitted: { promptId?: string | undefined }): boolean {
	return current === submitted || (submitted.promptId !== undefined && current?.promptId === submitted.promptId);
}

export async function submitSecret(name: string, value: string): Promise<SecretSubmitResult> {
	if (!sessionId || !pendingSecretPrompt) return 'vault_error';
	const sid = sessionId;
	const card = pendingSecretPrompt;
	const promptId = card.promptId;
	const ac = new AbortController();
	const timer = setTimeout(() => ac.abort(), SECRET_PUT_TIMEOUT_MS);
	try {
		// Store secret directly in vault (bypasses chat — value never enters SSE/messages)
		const vaultRes = await fetch(`${getApiBase()}/secrets/${encodeURIComponent(name)}`, {
			method: 'PUT',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ value }),
			signal: ac.signal,
		});
		// 403 has two readings, told apart by the response's `code`: a built-in provider's client
		// secret (only the profile's connection form writes it), or a name the platform manages.
		// They get different advice: for the first, asking again under another name would store
		// the secret outside that form, so it must not come back as managed_blocked.
		const refused: SecretSubmitResult | undefined = vaultRes.status === 403
			? await secretWriteRefusal(vaultRes).then((why) => (why === 'preset_client' || why === 'retired_preset_client' ? why : 'managed_blocked'))
			: undefined;
		// A 403 whose body did not arrive before the timeout is unread, not a managed name.
		const status: SecretSubmitResult = vaultRes.ok
			? 'saved'
			: refused !== undefined && !ac.signal.aborted
				? refused
				: 'vault_error';
		clearTimeout(timer);
		// The run may have asked a new question while the vault write was under way; its card
		// replaced this one and stays. A resume may have shown this same question again.
		if (isSameCard(pendingSecretPrompt, card)) pendingSecretPrompt = null;
		await fetch(`${getApiBase()}/sessions/${sid}/secret-saved`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ status: secretOutcomeWire(status), promptId }),
		});
		return status;
	} catch {
		clearTimeout(timer);
		if (isSameCard(pendingSecretPrompt, card)) pendingSecretPrompt = null;
		// Best-effort notify so the agent isn't stuck waiting — but if the
		// network is completely dead this POST will fail too, in which case
		// the engine's expireOld() / orphan watchdog eventually clears it.
		try {
			await fetch(`${getApiBase()}/sessions/${sid}/secret-saved`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ status: 'vault_error', promptId }),
			});
		} catch {/* swallow — engine will expire the prompt */}
		return 'vault_error';
	}
}

export async function cancelSecret(): Promise<void> {
	if (!sessionId || !pendingSecretPrompt) return;
	const dismissed = pendingSecretPrompt;
	const promptId = dismissed.promptId;
	const sid = sessionId;
	pendingSecretPrompt = null;
	let arrived = false;
	try {
		const res = await fetch(`${getApiBase()}/sessions/${sid}/secret-saved`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ status: 'canceled', promptId }),
		});
		arrived = res.status < 500;
	} catch { /* not arrived */ }
	if (arrived) return;
	// The run would wait on this prompt until it expires (hours): say so, and bring the card back
	// so the dismissal can be tried again, unless the user has moved to another thread or a new
	// prompt has taken its place.
	if (sessionId === sid && pendingSecretPrompt === null) pendingSecretPrompt = dismissed;
	addToast(t('chat.error_connection'), 'error', 6000);
}

export function getPendingSecretPrompt() {
	return pendingSecretPrompt;
}

export function getSecretPromptGeneration() {
	return secretPromptGeneration;
}

/** Outcome of a connect-mail submit. On `ok:false` the prompt stays open so
 *  the user can correct the app-password and retry (the engine turn keeps
 *  waiting); the error string drives a toast. */
export interface MailConnectSubmitResult { ok: boolean; error?: string }
const MAIL_CONNECT_TIMEOUT_MS = 30_000;

/**
 * Submit the app-password for a pending connect_mail prompt. The password goes
 * STRAIGHT to POST /api/mail/accounts (the allowed-on-managed route) → vault —
 * it never enters chat, SSE, or the agent context. On success the prompt is
 * settled `connected`; on failure it's left pending for a retry.
 */
export async function submitMailConnect(password: string): Promise<MailConnectSubmitResult> {
	if (!sessionId || !pendingMailConnect) return { ok: false, error: 'No pending connection' };
	const sid = sessionId;
	const p = pendingMailConnect;
	const promptId = p.promptId;
	const body: Record<string, unknown> = {
		id: p.id,
		displayName: p.displayName,
		address: p.address,
		preset: p.preset,
		type: p.type,
		credentials: { user: p.address, pass: password },
	};
	// The route rebuilds preset accounts from the preset table; for 'custom' it
	// needs the explicit servers (which it re-validates via assertPublicHost).
	if (p.preset === 'custom') {
		body['custom'] = { imap: p.imap, smtp: p.smtp };
	}
	const ac = new AbortController();
	const timer = setTimeout(() => ac.abort(), MAIL_CONNECT_TIMEOUT_MS);
	try {
		const res = await fetch(`${getApiBase()}/mail/accounts`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(body),
			signal: ac.signal,
		});
		clearTimeout(timer);
		if (!res.ok) {
			const err = (await res.json().catch(() => ({}))) as { error?: string };
			// Keep the prompt pending — the engine turn is still awaiting, the user
			// can correct the password and resubmit.
			return { ok: false, error: err.error ?? `Connection failed (${res.status})` };
		}
		// A newer question that replaced this card while the account was saved keeps its card;
		// the same question shown again by a resume does not.
		if (isSameCard(pendingMailConnect, p)) pendingMailConnect = null;
		await fetch(`${getApiBase()}/sessions/${sid}/mail-connected`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ status: 'connected', promptId }),
		});
		return { ok: true };
	} catch {
		clearTimeout(timer);
		return { ok: false, error: 'Connection failed — please try again.' };
	}
}

export async function cancelMailConnect(): Promise<void> {
	if (!sessionId || !pendingMailConnect) return;
	const dismissed = pendingMailConnect;
	const promptId = dismissed.promptId;
	const sid = sessionId;
	pendingMailConnect = null;
	let arrived = false;
	try {
		const res = await fetch(`${getApiBase()}/sessions/${sid}/mail-connected`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ status: 'canceled', promptId }),
		});
		arrived = res.status < 500;
	} catch { /* not arrived */ }
	if (arrived) return;
	// The run would wait on this prompt until it expires (hours): say so, and bring the card back
	// so the dismissal can be tried again, unless the user has moved to another thread or a new
	// prompt has taken its place.
	if (sessionId === sid && pendingMailConnect === null) pendingMailConnect = dismissed;
	addToast(t('chat.error_connection'), 'error', 6000);
}

export function getPendingMailConnect() {
	return pendingMailConnect;
}

export function getPendingTestQuestion() {
	return pendingTestQuestion;
}

export function getMailConnectGeneration() {
	return mailConnectGeneration;
}

/**
 * The card `checkPendingPrompt` brought back: a question (its card has the X that cancels it), a
 * decision (an approval or a deep-consent card, which have no X), another kind of prompt, or none.
 */
export type PendingCard = 'question' | 'decision' | 'other' | null;

/** Whether `incoming` names the prompt whose card is open already. A prompt without an id is
 *  never the same one, so it is set as before. */
function sameOpenPrompt(open: string | undefined, incoming: unknown): boolean {
	return typeof open === 'string' && open.length > 0 && incoming === open;
}

/**
 * Check the server for a pending prompt that survived a disconnect/refresh.
 * Restores pendingPermission or pendingSecretPrompt so the UI re-shows it, and says which card.
 */
export async function checkPendingPrompt(onAnswered?: (nothingOpen: boolean) => void): Promise<PendingCard> {
	const sid = sessionId;
	if (!sid) return null;
	let card: PendingCard = null;
	try {
		// `sessionId` is `sid` here (no await between); the polled-routes list names this spelling.
		const res = await fetch(`${getApiBase()}/sessions/${sessionId}/pending-prompt`);
		if (!res.ok) return null;
		const data = (await res.json()) as Record<string, unknown>;
		// The chat may have changed while the request ran: the card belongs to the chat it was
		// asked for, and set now it would show in another one.
		if (sessionId !== sid) return null;
		// This call got the server's word on what is open; a failed one knows nothing about it.
		onAnswered?.(data['pending'] === false);
		pendingTestQuestion = null;
		if (!data['pending']) return null;
		// A member's test question, as the owner is shown it: only whom it waits for (U-529). It
		// brings back no card (the owner may not answer it), so a card still set from an earlier
		// question goes, and the caller hears of none: nothing waits for the owner here.
		if (typeof data['testQuestionOf'] === 'string' && data['testQuestionOf'].length > 0) {
			pendingPermission = null;
			pendingTabsPrompt = null;
			pendingSecretPrompt = null;
			pendingMailConnect = null;
			pendingTestQuestion = { promptId: String(data['promptId'] ?? ''), who: data['testQuestionOf'] };
			return null;
		}

		const promptType = data['promptType'] as string;
		const kind = data['kind'] as string | undefined;
		// Restored the same way for every kind: a prompt that named its workflow
		// while the stream was live must still name it after a reload (v52).
		const origin = originFromPending(data['origin']);
		if (promptType === 'ask_user' && kind === 'tabs' && Array.isArray(data['questions'])) {
			pendingTabsPrompt = {
				promptId: String(data['promptId'] ?? ''),
				questions: data['questions'] as TabsPromptQuestion[],
				partialAnswers: Array.isArray(data['partialAnswers']) ? (data['partialAnswers'] as (string | null)[]) : undefined,
				...promptClock(data),
				origin,
			};
			card = 'other';
		} else if (promptType === 'ask_user') {
			pendingPermission = {
				question: String(data['question'] ?? ''),
				segments: parsePromptSegments(data['segments']),
				options: data['options'] as string[] | undefined,
				...promptClock(data),
				promptId: data['promptId'] as string | undefined,
				// Restore multi-select pills on reconnect (v33) — without this the
				// prompt degraded to single-select after a reload mid-prompt.
				multiSelect: data['multiSelect'] === true,
				origin,
				...(isConsentKind(data['consent']) ? { consent: data['consent'] } : {}),
				...(isConsentAction(data['consentAction']) ? { consentAction: data['consentAction'] } : {}),
				...(data['consentLanguage'] === 'de' || data['consentLanguage'] === 'en' ? { consentLanguage: data['consentLanguage'] } : {}),
				...consentDoorOf(data),
			};
			card = isConsentCard(pendingPermission.consent) ? 'decision' : 'question';
		} else if (promptType === 'ask_secret') {
			// The card already open for this prompt stays, with what the user has typed into it: a
			// reconnect asks again, and setting it anew would clear the field.
			if (sameOpenPrompt(pendingSecretPrompt?.promptId, data['promptId'])) return 'other';
			pendingSecretPrompt = {
				name: String(data['secretName'] ?? ''),
				prompt: String(data['question'] ?? ''),
				keyType: data['secretKeyType'] as string | undefined,
				promptId: data['promptId'] as string | undefined,
				origin,
			};
			secretPromptGeneration++;
			card = 'other';
		} else if (promptType === 'connect_mail' && data['mailConnect']) {
			if (sameOpenPrompt(pendingMailConnect?.promptId, data['promptId'])) return 'other';
			const mc = data['mailConnect'] as Record<string, unknown>;
			pendingMailConnect = {
				promptId: data['promptId'] as string | undefined,
				id: String(mc['id'] ?? ''),
				displayName: String(mc['displayName'] ?? ''),
				address: String(mc['address'] ?? ''),
				preset: String(mc['preset'] ?? ''),
				type: String(mc['type'] ?? 'personal'),
				imap: mc['imap'] as MailConnectServerView,
				smtp: mc['smtp'] as MailConnectServerView,
				appPasswordUrl: mc['appPasswordUrl'] as string | undefined,
				requires2FA: mc['requires2FA'] as boolean | undefined,
				origin,
			};
			mailConnectGeneration++;
			card = 'other';
		}
	} catch {
		// Non-critical — prompt check failed, user can still interact normally
	}
	return card;
}

/** Stop the current run. Resolves false when the stop request could not be sent (it may still
 *  have reached the server); never rejects. */
export async function abortRun(): Promise<boolean> {
	if (!sessionId) return false;
	// Cancel the 409 "busy" poll first (synchronous) so the loop stops
	// re-POSTing /run before the server /abort round-trip even begins. The poll it cuts is
	// named, so the message it held is marked as stopped by the user when the loop ends on it. A stop
	// while no poll is open cuts nothing; the stop stamp below still ends the turn's next wait and
	// marks its message.
	if (_queuePollController) _userStoppedPolls.add(_queuePollController);
	_queuePollController?.abort();
	_queuePollController = null;
	// Stamp the stop BEFORE the round-trip — see _userStoppedEpochs. The server
	// may end the stream (terminal-less) before this fetch resolves, and the
	// run's own cleanup then reads this flag.
	// Not the stream of a turn sent in another thread: a thread opened since claims no stream, and
	// a send left waiting there for its retry keeps going.
	const streamThread = _liveTurnEpochs.get(streamEpoch);
	if (streamThread === undefined || streamThread === sessionId) {
		_userStoppedEpochs.add(streamEpoch);
		_retryWaits.get(streamEpoch)?.();
	}
	// A send of this thread that still waits under an older stream (a run attached since claimed a
	// newer one) is stopped with it: it sends nothing again.
	for (const [epoch, threadId] of _liveTurnEpochs) {
		if (threadId !== sessionId || epoch === streamEpoch) continue;
		_userStoppedEpochs.add(epoch);
		_retryWaits.get(epoch)?.();
	}
	try {
		await fetch(`${getApiBase()}/sessions/${sessionId}/abort`, { method: 'POST' });
	} catch {
		// The request failed, but it may have reached the server with only the answer lost, so the
		// stamp stays: reading a stopped run's end as a dropped turn could send it again. Keep the
		// run's state so the user can stop it again, and say so.
		addToast(t('chat.error_connection'), 'error', 6000);
		return false;
	}
	endStreaming();
	streamingActivity = 'idle';
	streamingToolName = null;
	streamingToolPhase = null;
	return true;
}

let isCompacting = $state(false);

export function getIsCompacting(): boolean {
	return isCompacting;
}

/**
 * Trigger a manual compaction of the conversation. Server summarizes the
 * history in-place. Safe to call before auto-compact's 75% threshold fires —
 * useful when a single turn is about to blow past the window via a large
 * tool response (see feedback from 2026-04-23 pillar-run: auto-compact ran
 * too late to save tokens).
 */
export async function compactNow(): Promise<{ ok: boolean; error?: string }> {
	if (!sessionId) return { ok: false, error: 'no-session' };
	if (isCompacting) return { ok: false, error: 'already-compacting' };
	if (isStreaming) return { ok: false, error: 'streaming' };

	isCompacting = true;
	try {
		const res = await fetch(`${getApiBase()}/sessions/${sessionId}/compact`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({}),
		});
		// Server returns 409 when a /run is in flight; surface that as the same
		// soft error code the local guard uses so the caller can suppress the
		// generic compact_failed toast for an unavoidable race.
		if (res.status === 409) return { ok: false, error: 'streaming' };
		if (!res.ok) {
			const detail = await res.text().catch(() => `HTTP ${res.status}`);
			return { ok: false, error: detail };
		}
		const data = await res.json() as { ok: boolean; summary: string; occupancyBefore?: number; occupancyAfter?: number };
		// Show the same visible marker as an auto-compaction so a user-triggered
		// compaction is transparent in the transcript (the manual /compact path has
		// no active SSE to stream context_compacted). The server also persisted it.
		if (data.ok) {
			const prevPct = contextBudget?.usagePercent ?? 0;
			messages.push({ role: 'assistant', content: '', compactionNote: {
				previousPercent: prevPct,
				// `typeof === 'number'`, matching the SSE branch — not `!== undefined`.
				// The declared type says `number | undefined`, and a looser check lets
				// a non-number through and makes that declaration a runtime lie. Today
				// the only reader guards for itself; the next one might not.
				...(typeof data.occupancyBefore === 'number' ? { occupancyBefore: data.occupancyBefore } : {}),
				...(typeof data.occupancyAfter === 'number' ? { occupancyAfter: data.occupancyAfter } : {}),
			} });
		}
		// Reset local state so the UI reflects the compacted server-side view.
		contextBudget = null;
		compactionOffer = null;
		return { ok: data.ok };
	} catch (err) {
		return { ok: false, error: err instanceof Error ? err.message : String(err) };
	} finally {
		isCompacting = false;
	}
}

/** Ask the server for the open review; true when it answered (with or without one). */
function fetchChangeset(): Promise<boolean> {
	const run = loadChangeset();
	_changesetFetch = run;
	void run.finally(() => { if (_changesetFetch === run) _changesetFetch = null; });
	return run;
}

async function loadChangeset(): Promise<boolean> {
	if (!sessionId) return false;
	// The answer is about the thread open when it was asked for. Once another thread is shown (or
	// this one was opened again) it says nothing about the view: it sets no card there, and it is
	// no answer for that view's queue.
	const sid = sessionId;
	const gen = _resumeGeneration;
	const stale = (): boolean => sessionId !== sid || _resumeGeneration !== gen;
	changesetLoading = true;
	try {
		// No time limit of its own: a slow answer that carries a review must still show it, and a
		// queued turn waits for it. A fetch the network ends lands in the catch and frees the queue.
		const res = await fetch(`${getApiBase()}/sessions/${sid}/changeset`);
		const data = res.ok ? (await res.json()) as { hasChanges: boolean; runId?: string; files: ChangesetFileInfo[] } : null;
		// Checked once the whole answer is in. The same thread opened again: its review is read
		// again, for that opening.
		if (stale()) return sessionId === sid ? await loadChangeset() : false;
		// No session on the server (restarted, or dropped): it holds no review, which is an answer.
		if (res.status === 404) return true;
		if (!data) return false;
		if (data.hasChanges && data.files.length > 0) {
			pendingChangeset = data.files;
			pendingChangesetRunId = data.runId ?? null;
		}
		if (rollbackStopped && (!(data.hasChanges && data.files.length > 0) || rollbackStopped.runId !== (data.runId ?? null))) rollbackStopped = null;
		return true;
	} catch { return false; /* best-effort — don't block UX */ }
	finally { changesetLoading = false; }
}

/** The most file names the "not restored" message lists before it counts the rest. */
const NOT_RESTORED_SHOWN = 5;

/** File names for a message the person acts on: at most {@link NOT_RESTORED_SHOWN}, then a count. */
function namedFiles(names: string[]): string {
	const shown = names.slice(0, NOT_RESTORED_SHOWN).join(', ');
	return names.length > NOT_RESTORED_SHOWN
		? tf('changeset.not_restored_more', { files: shown, n: String(names.length - NOT_RESTORED_SHOWN) })
		: shown;
}

export async function submitChangesetReview(
	action: 'accept' | 'rollback' | 'partial',
	rolledBackFiles?: string[],
): Promise<void> {
	if (!sessionId) return;
	// The answer is about this thread as it is open now. When another thread is shown by the time
	// the server answers (or this one was opened again), the review and the queue on screen are
	// not the ones answered: nothing here clears or drains them.
	const sid = sessionId;
	const gen = _resumeGeneration;
	const stale = (): boolean => sessionId !== sid || _resumeGeneration !== gen;
	// The server refuses an answer whose run is not the one holding the changes now.
	const body: Record<string, unknown> = { action, runId: pendingChangesetRunId };
	// The card as it was answered: a rollback that stops partway brings back what is left of it.
	const shown = pendingChangeset;
	const shownRunId = pendingChangesetRunId;
	if (action === 'partial' && rolledBackFiles) {
		body['rolledBackFiles'] = rolledBackFiles;
	}
	let status: number;
	let res: Response;
	try {
		res = await fetch(`${getApiBase()}/sessions/${sid}/changeset/review`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(body),
		});
		status = res.status;
	} catch {
		// Unknown whether it arrived: the review stays open, so the user can answer again.
		addToast(t('changeset.review_unsent'), 'error', 5000);
		return;
	}
	if (!stale()) {
		pendingChangeset = null;
		pendingChangesetRunId = null;
	}
	if (status >= 200 && status < 300) {
		if (!stale()) rollbackStopped = null;
		// A rollback leaves a file as it is when it was replaced or linked since the review, or
		// could not be written. Closing the review without a word would read as all restored.
		const answer = await res.json().then(
			(j: unknown) => j as { notRestored?: unknown; rolledBack?: unknown } | null,
			() => null,
		);
		const notRestored = answer?.notRestored;
		// No count (`rolledBack: null`): the server could not read the changes and rolled back
		// from the backups alone, so it does not know why a file stayed. The usual reason would
		// be a guess; this answer says the reason is unknown.
		const reasonUnknown = answer?.rolledBack === null;
		const names = Array.isArray(notRestored) ? notRestored.filter((f): f is string => typeof f === 'string') : [];
		if (names.length > 0) {
			// The person has to act on this list: it stays until they close it, and names at most five.
			addToast(tf(reasonUnknown ? 'changeset.not_restored_unknown' : 'changeset.not_restored', { files: namedFiles(names) }), 'error', null);
		}
		// The turns queued behind the run that opened the review go now.
		if (!stale()) drainQueueSoon(100);
		return;
	}
	const failed = await res.json().then(
		(j: unknown) => j as { code?: unknown; notRestored?: unknown } | null,
		() => null,
	);
	if (failed?.code === 'rollback_aborted') {
		// The rollback stopped partway. The server keeps the review with what is left, and its
		// backups: the card comes back with those files and says what is not restored yet, so the
		// person can try again or accept them, and the held messages keep waiting on it.
		const left = Array.isArray(failed.notRestored) ? failed.notRestored.filter((f): f is string => typeof f === 'string') : [];
		if (stale()) return;
		// Nothing named: the throw came after the last file was back, and there is nothing to retry.
		rollbackStopped = left.length > 0 ? { runId: typeof body['runId'] === 'string' ? body['runId'] : null, files: left } : null;
		// Until the server's card arrives, the card shows what is left of the one answered, so the
		// sentence is on screen even when that fetch fails.
		const rest = (shown ?? []).filter((f) => left.includes(f.file));
		// Read back after the assignment: the state holds its own proxy of `rest`, not `rest`.
		let provisional: typeof pendingChangeset = null;
		if (rest.length > 0) {
			pendingChangeset = rest;
			pendingChangesetRunId = shownRunId;
			provisional = pendingChangeset;
		}
		const answered = await fetchChangeset();
		if (!answered || stale()) return;
		// The server answered without a card (none open any more, or no session): the card shown
		// for the meantime claims a review it just denied, so it goes, and so does the sentence.
		// The files it named may still carry the change, and their backups may be gone: the person
		// is told which, as when a rollback leaves files without knowing why, before the message goes.
		if (provisional !== null && pendingChangeset === provisional) {
			pendingChangeset = null;
			pendingChangesetRunId = null;
			rollbackStopped = null;
			addToast(tf('changeset.not_restored_unknown', { files: namedFiles(left) }), 'error', null);
		}
		// The drain waits while a card is shown, so this sends only once the review is over.
		drainQueueSoon(100);
		return;
	}
	// The answer did nothing. Closing the review silently would read as done: say so, and show
	// what is pending now. 409 is the review of an earlier run, or a run in progress.
	addToast(t(status === 409 ? 'changeset.review_refused' : 'changeset.review_failed'), 'info', 5000);
	// Only an answer from the server says nothing is pending: a failed fetch leaves no review
	// shown, and the queued turns would go past the one the server still holds.
	if (stale()) return;
	if (await fetchChangeset() && !stale()) drainQueueSoon(100);
}

export function cancelQueue(): void {
	// Remove queued user messages from chat
	messages = messages.filter((m) => !m.queued);
	messageQueue = [];
}

/**
 * Remove a single queued user message — both the rendered bubble and its
 * matching `messageQueue` entry. Matched strictly by `queueId` so duplicate
 * content, custom displayText (where bubble.content ≠ queue.task), and
 * concurrent dequeues don't desync the FIFO. If the queue entry has already
 * been shifted (run is starting), this is a no-op so the run isn't left
 * with an orphaned bubble.
 */
export function removeQueuedMessage(target: ChatMessage): void {
	const id = target.queueId;
	if (id === undefined) return;

	const queueIdx = messageQueue.findIndex((q) => q.id === id);
	if (queueIdx === -1) return;

	const msgIdx = messages.findIndex((m) => m.queueId === id);
	if (msgIdx === -1 || !messages[msgIdx]?.queued) return;

	messages.splice(msgIdx, 1);
	messageQueue.splice(queueIdx, 1);
}

/** DK-UX: undo a just-made trusted durable write (the inline "rückgängig" chip). A USER
 *  action on a user-scope route — retires the active entry (status → superseded). Not an
 *  agent tool, so the agent can never self-undo; only the person clicking can. */
export async function retireKnowledge(msgIdx: number, id: string): Promise<void> {
	const chip = messages[msgIdx]?.knowledgeWrites?.find((w) => w.id === id);
	// The guard, the 2xx gate and the transition live in `performRetire` (tested in the
	// ordinary suite); this wrapper supplies only the transport and the failure toast.
	const outcome = await performRetire(chip, async () => {
		const res = await fetch(`${getApiBase()}/knowledge/entries/${id}/retire`, { method: 'POST' });
		return { ok: res.ok };
	});
	if (outcome === 'failed') addToast(t('chat.knowledge.undo_failed'), 'error', 4000);
}

/** DK-UX: resolve an untrusted durable capture from the inline review chip. Routes to the
 *  EXISTING queue-review endpoint (approve/edit_approve/reject) — a USER act on a user-scope
 *  route, never agent-callable, so the agent can never self-approve its injected capture. */
export async function reviewKnowledge(
	msgIdx: number,
	id: string,
	action: 'approve' | 'edit_approve' | 'reject',
	editedText?: string,
): Promise<void> {
	const chip = messages[msgIdx]?.knowledgeWrites?.find((w) => w.id === id);
	// Success-only transition (incl. "failed edit_approve keeps the editor open") lives in
	// `performReview` (tested in the ordinary suite); this wrapper is transport + toasts.
	const result = await performReview(chip, action, editedText, async () => {
		const res = await fetch(`${getApiBase()}/knowledge/queue/${id}/review`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(reviewRequestBody(action, editedText)),
		});
		if (res.ok) return { ok: true, errorMessage: null };
		const body = (await res.json().catch(() => null)) as { error?: string } | null;
		return { ok: false, errorMessage: parseReviewFailure(res.status, body) };
	});
	if (result.outcome === 'failed') {
		addToast(result.errorMessage ?? t('chat.knowledge.review_failed'), 'error', 4000);
	} else if (result.outcome === 'resolved') {
		// One fewer waiting in this thread — the banner must not keep claiming otherwise
		// after the person has just dealt with it.
		void refreshThreadPendingCount();
	}
}

export function getMessages() {
	return messages;
}
/**
 * A question's countdown, from the time the server says it has left (`expiresInMs`, read from
 * the stored question's own end), counted from now. A reload asks the server again, so it does not
 * restart a full day. Without it (an older engine) the card shows no countdown rather than a
 * guessed one.
 */
function promptClock(data: Record<string, unknown>): { timeoutMs: number | undefined; receivedAt: number } {
	const left = data['expiresInMs'];
	return { timeoutMs: typeof left === 'number' && Number.isFinite(left) && left >= 0 ? left : undefined, receivedAt: Date.now() };
}

/** The codes `done.notice` may carry: a run the engine ended with a sentence of its own. */
const ENGINE_NOTICES = ['content_refused', 'run_blocked'] as const;
/** How the engine opens a hook's block, in the instance's language; the note's title says it, so
 *  the line keeps the reason. */
const RUN_BLOCKED_PREFIXES = ['Run blocked: ', 'Lauf blockiert: '] as const;
function engineNotice(value: unknown): (typeof ENGINE_NOTICES)[number] | undefined {
	return ENGINE_NOTICES.find((c) => c === value);
}
/** The note block for lynox's own sentence; a run the spending cap blocked carries which cap. */
function noticeBlock(code: (typeof ENGINE_NOTICES)[number], result: string, budget: BudgetNoteRef | undefined): ContentBlock {
	const prefix = code === 'run_blocked' ? RUN_BLOCKED_PREFIXES.find((p) => result.startsWith(p)) : undefined;
	const text = prefix !== undefined ? result.slice(prefix.length) : result;
	return code === 'run_blocked' && budget !== undefined ? { type: 'notice', code, text, budget } : { type: 'notice', code, text };
}
/** Add a temporary placeholder message (e.g. voice transcription bubble). Returns its index. */
export function pushPlaceholder(content: string): number {
	const idx = messages.length;
	messages.push({ role: 'user', content, createdAt: new Date().toISOString(), placeholder: true });
	return idx;
}
/** Update placeholder content at given index (for live transcription). */
export function updatePlaceholder(idx: number, content: string): void {
	if (idx >= 0 && idx < messages.length) {
		messages[idx] = { ...messages[idx]!, role: 'user', content };
	}
}
/** Remove placeholder at given index. */
export function removePlaceholder(idx: number): void {
	if (idx >= 0 && idx < messages.length) {
		messages.splice(idx, 1);
	}
}
export function getIsStreaming() {
	return isStreaming;
}
export function getStreamingActivity() {
	return streamingActivity;
}
export function getStreamingToolName() {
	return streamingToolName;
}
/** Active sub-phase for the running tool, or null if the tool hasn't
 *  emitted any progress events. Consumers should prefer this label over
 *  the generic `streamingToolName` mapping when set. */
export function getStreamingToolPhase(): { tool: string; phase: string } | null {
	return streamingToolPhase;
}
/** Wall-clock when the currently running tool call began. Null between
 *  tool calls (text/thinking). Consumers should also gate on isStreaming. */
export function getCurrentToolStartedAt(): number | null {
	return currentToolStartedAt;
}
/** Wall-clock of the last SSE event (any kind, incl. server heartbeat).
 *  Used to detect "connection seems slow" without a hard disconnect. */
export function getLastEventAt(): number | null {
	return lastEventAt;
}
/** Highest run-event seq applied to the current stream — the `?since=` value a
 * resumable re-subscribe uses to replay-then-tail after a disconnect (PR-E). */
export function getLastAppliedSeq(): number {
	return lastAppliedSeq;
}
export function getQueueLength() {
	return messageQueue.length;
}

// --- Follow-ups ------------------------------------------------------------
// The deferred-follow-ups tray was removed on 2026-08-08. It captured the
// un-taken siblings of a clicked pill AUTOMATICALLY and pinned them above the
// composer until dismissed by hand, which is the wrong default in two ways: it
// decided for the user what was worth keeping, and it then had to guess whether
// a later, rephrased suggestion was the same one — a string comparison the model
// defeats every turn. It also cost a permanent row of chips on mobile.

/** Run a follow-up pill: send it as a fresh in-context turn. */
export function takeFollowUp(clicked: FollowUpSuggestion): void {
	void sendMessage(clicked.task);
}

/** Monotonic counter, bumped each time a streaming text block closes. */
export function getCompletedTextBlockGen(): number {
	return completedTextBlockGen;
}
/** Snapshot of the last completed text block (read after `getCompletedTextBlockGen()` increments). */
export function getCompletedTextBlock(): { content: string; key: string } {
	return { content: completedTextBlockContent, key: completedTextBlockKey };
}
export function getPendingPermission() {
	return pendingPermission;
}
export function getPendingTabsPrompt() {
	return pendingTabsPrompt;
}

/**
 * Unified head-of-queue prompt for the active session. The three legacy
 * pendingX vars stay as separate state (their reply paths differ); this
 * just returns the first non-null in priority order: secret > permission
 * > tabs. PromptAnchor renders the question text; the existing inline
 * forms still drive the answer.
 */
export type PromptKind = 'permission' | 'tabs' | 'secret' | 'mail';

export interface PendingPromptHead {
	kind: PromptKind;
	question: string;
	/** A confirmation's frame/value split, when the engine sent one: the bar shows its frame as the
	 *  words its markdown reads as and each value in its box (`promptBarSegments`). */
	segments?: PromptSegment[];
	promptId?: string;
	options?: string[];
	/** Which of the engine's own confirmations it is, by its marker. */
	consent?: ConsentKind;
	/** The language that confirmation is worded in (`PermissionPrompt.consentLanguage`). */
	consentLanguage?: Locale;
	/** The workflow step that raised it. The anchor is the surface shown when
	 *  the dialog is scrolled out of view — i.e. exactly when the user has the
	 *  least context for what they are being asked. */
	origin?: PromptOrigin;
}

export function getPendingPrompt(): PendingPromptHead | null {
	return selectPendingPromptHead(pendingPermission, pendingTabsPrompt, pendingSecretPrompt, pendingMailConnect);
}

/** Epoch ms when the active pipeline run started. null when no run. */
export function getRunStartedAt(): number | null {
	return runStartedAt;
}

/** How many prompts the active run has fired (used for "Frage N" counter). */
export function getRunPromptCount(): number {
	return runPromptCount;
}
/** Bumped each time an answer named no question: the chat moves focus to the sentence then. */
let unmatchedAnswerCount = $state(0);
export function getUnmatchedAnswerCount(): number {
	return unmatchedAnswerCount;
}

export function getChatError() {
	return chatError;
}
export function getChatErrorDetail() {
	return chatErrorDetail;
}
export function getAuthError() {
	return authError;
}
export function getSessionModel() {
	return sessionModel;
}
/** The current thread's capability tier (`fast`/`balanced`/`deep`), or null before
 *  a session exists. Drives the per-thread model control (P1 §5.1b) — unlike
 *  {@link getSessionModel}, never a concrete model-id. */
export function getSessionTier() {
	return sessionTier;
}
/** The tier the chat runs on, for its model row: {@link getSessionTier}, except that a contained
 *  chat on Fast shows the tier the engine raises it to (`contained-tier-floor.ts`). */
export function getDisplayTier() {
	return sessionTier === null ? null : runTierFor(sessionTier);
}
/** The tier this chat runs on when `tier` is chosen: a contained chat on Fast runs on its floor tier. */
export function runTierFor(tier: string): string {
	return threadContained && tier === 'fast' && threadFloorTier !== null ? threadFloorTier : tier;
}
export function getContextWindow() {
	return contextWindow;
}
export function getContextBudget() {
	return contextBudget;
}
/** Usage % at which the engine offered "prepare & compact", or null if no
 *  pending offer. Drives the banner's compact affordance + agent suggestion. */
export function getCompactionOffer() {
	return compactionOffer;
}
export function getRetryStatus() {
	return retryStatus;
}
export function getIsOffline() {
	return isOffline;
}
export function clearError() {
	chatError = null;
	chatErrorDetail = null;
	authError = false;
}
/** The files a stopped rollback of the open review has not restored yet, or null. */
export function getRollbackStopped(): string[] | null {
	return rollbackStopped?.files ?? null;
}

export function getPendingChangeset() {
	return pendingChangeset;
}
export function getSkipExtraction() {
	return skipExtraction;
}

/** The link policy for model text in this thread (`MarkdownRenderer`'s `links`). */
export function getLinkPolicy(): LinkPolicy {
	return linkPolicy;
}

export function getThreadContained() {
	return threadContained;
}
export function getThreadContainedUnknown(): ContainedUnknown | null {
	return threadContainedUnknown;
}
export function getThreadReadRefusal(): ContainedReadKey | null {
	return threadReadRefusal;
}
/**
 * Whether the open chat is contained now: a run may have contained it since it was opened (a
 * store request). Read from the thread itself, not the list, which holds only its first page.
 */
/**
 * A run of this chat ended, by any path: done, a stop, an error, a dropped stream, a re-attach
 * that found it finished. The one place that reads whether it contained the chat; every path
 * that ends a run reaches it, through {@link endStreaming} or directly where no stream was open.
 * `answer` is the run's own answer, for the line under it.
 */
function runEnded(answer: ChatMessage | null): void {
	void refreshThreadContained({ afterRun: true, answer });
}

/**
 * Window event sent when a run of the open chat stopped streaming in this tab: done, a stop, an
 * error, a dropped stream. Not every run end: runs in other tabs, a run in a chat the user left,
 * and a stop from a tab without the stream send none. The status bar reads today's cost again on it, instead of waiting for its next
 * poll. Several may come for one run (a stop sends one when the server confirms the stop and one
 * when the stream closes); a listener coalesces them. Only the one at the stream's close is sure
 * to come after the server stored the run: the stop's confirmation arrives while the run may
 * still be winding down.
 */
export const RUN_ENDED_EVENT = 'lynox:run-ended';

function signalRunEnded(): void {
	// Only a notice: a page without window events (a test's stand-in) does not stop a run's end.
	if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') window.dispatchEvent(new Event(RUN_ENDED_EVENT));
}

/** The stream of the open chat's run stopped: no longer streaming, and {@link runEnded}. The only
 *  way to clear `isStreaming` but for the resets of a new or reopened chat. */
function endStreaming(answer: ChatMessage | null = null): void {
	isStreaming = false;
	// A stream that ended without the engine's word on its documents: say so until the next read.
	if (answer !== null && answer.frames === undefined) answer.frames = 'reload';
	runEnded(answer);
	signalRunEnded();
}

async function refreshThreadContained(opts: { afterRun?: boolean; answer?: ChatMessage | null } = {}): Promise<void> {
	const sid = sessionId;
	if (!sid) return;
	// A recorded containment does not end, so there is nothing to read again — unless this run's
	// answer may still need its line (an earlier read at the same run end, without the answer,
	// may have seen it first). A failed check is read again: the engine may read the record now.
	const answerOwed = opts.afterRun === true && !!opts.answer && !containedAtRunStart && !opts.answer.containedNotice;
	if (threadContained && threadContainedUnknown === null && !answerOwed) return;
	const res = await fetch(`${getApiBase()}/threads/${encodeURIComponent(sid)}`).catch(() => null);
	if (!res?.ok || sessionId !== sid) return;
	const data = (await res.json().catch(() => null)) as { thread?: { contained?: boolean; contained_unknown?: unknown; floor_tier?: unknown } | null } | null;
	// Checked again after the body: the user may have switched chats while it arrived.
	if (sessionId !== sid || !data?.thread) return;
	if (data.thread.contained !== true) {
		// Only a failed check is taken back, as it stands now: a lock that landed meanwhile (the
		// switch's refusal, another read) is newer than this answer.
		if (threadContainedUnknown !== null) {
			threadContained = false;
			threadContainedUnknown = null;
		}
		return;
	}
	threadContained = true;
	threadContainedUnknown = readContainedUnknown(data.thread.contained_unknown);
	threadFloorTier = data.thread.floor_tier === 'balanced' ? 'balanced' : null;
	// A run of this chat already going began with the chat contained, as it is now known.
	if (threadContainedUnknown === null && isStreaming) containedAtRunStart = true;
	// A record that could not be read says nothing about this run: no line under its answer.
	if (threadContainedUnknown !== null) return;
	// The run that just ended made this chat read-only: say so in the history, once, under its
	// answer. A mark on that answer, not a message of its own: the history keeps the server's
	// length, and the answer stays the last message, which its follow-ups hang on. The run's own
	// answer, by object: the last assistant message may be a compaction note or a queued run's
	// answer by now. A run whose answer is gone (an empty one is removed), and a chat opened as
	// contained, get no line; the bar above the input says it.
	const answer = opts.answer;
	if (answerOwed && answer && messages.indexOf(answer) >= 0) {
		answer.containedNotice = true;
		persistChat();
	}
}

export function getContainedOrigin(): { id: string; removedHidden: boolean } | null {
	return containedOrigin;
}

/** The input text "Plan in a new chat" left for the composer, until the chat's first run. */
export function getContainedPrefill(): string | null {
	return containedPrefillText;
}

/**
 * "Plan in a new chat": open a new chat whose input holds the user's own words from this one,
 * unsent, and whose first run tells the engine it came from a chat that only reads.
 */
export function planInNewChat(): void {
	const from = sessionId;
	// Not where the engine could not read the record: every chat is locked then, a new one too.
	if (!from || !threadContained || threadContainedUnknown !== null) return;
	const prefill = containedPrefill(messages);
	newChat();
	containedOrigin = { id: from, removedHidden: prefill.removedHidden };
	containedPrefillText = prefill.text;
}

/** The chat that only reads this chat was opened from, if this device kept it. Whether that chat
 *  still exists and still only reads, the thread list says (`wayBackTarget`). */
export function getWayBackOrigin(): string | null {
	return wayBackOrigin;
}

/** The sentence "Back to the shop chat" left for the composer, until a run is sent there. */
export function getWayBackPrefill(): string | null {
	return wayBackPrefillText;
}

/**
 * "Back to the shop chat": open the chat this one came from, with `sentence` for its composer,
 * unsent. The sentence is fixed text of the app; nothing from this chat goes with it.
 */
export function returnToOriginChat(sentence: string): void {
	const origin = wayBackOrigin;
	if (origin === null || origin === sessionId) return;
	// The opening clears the old sentence first (synchronously), then this one takes its place.
	void resumeThread(origin);
	wayBackPrefillText = sentence;
}
export async function toggleSkipExtraction(): Promise<void> {
	const sid = sessionId;
	if (!sid) return;
	const newValue = !skipExtraction;
	skipExtraction = newValue;
	// No answer, or a server error that names no stored state, leaves what the server holds
	// unknown; `privateToggleNoAnswer` says why the switch then shows off.
	const res = await fetch(`${getApiBase()}/threads/${sid}`, {
		method: 'PATCH',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ skip_extraction: newValue }),
	}).catch(() => null);
	if (!res?.ok) {
		const body: unknown = res ? await res.json().catch(() => null) : null;
		const failure = privateToggleOutcomeUnknown(res?.status ?? null, body)
			? privateToggleNoAnswer()
			: privateToggleFailure(!newValue, body);
		skipExtraction = failure.skip;
		if ('contained' in failure && failure.contained) {
			threadContained = true;
			threadContainedUnknown = failure.unknown ?? null;
		}
		addToast('contained' in failure && failure.contained ? containedTextKeys('error', failure.unknown ?? null).map((k) => t(k)).join(' ') : t(failure.messageKey), 'error');
	}
	// Refresh thread list so sidebar indicator updates
	void loadThreads();
}
export function getChangesetLoading() {
	return changesetLoading;
}
export function exportAsMarkdown(): string {
	const lines: string[] = [];
	for (const msg of messages) {
		if (msg.role === 'user') {
			lines.push(`## User\n\n${msg.content}\n`);
		} else {
			lines.push(`## lynox\n`);
			if (msg.content) lines.push(`${msg.content}\n`);
		}
		lines.push('---\n');
	}
	return lines.join('\n');
}

export function exportAsJSON(): string {
	// A bulk target's name over its chat is on screen only (`ChatMessage.reference`): not in the file either.
	return JSON.stringify({ exported: new Date().toISOString(), messages: messages.map(({ reference: _shown, ...m }) => m) }, null, 2);
}

export function downloadExport(format: 'md' | 'json'): void {
	const content = format === 'md' ? exportAsMarkdown() : exportAsJSON();
	const type = format === 'md' ? 'text/markdown' : 'application/json';
	const ext = format === 'md' ? 'md' : 'json';
	const blob = new Blob([content], { type });
	const url = URL.createObjectURL(blob);
	const a = document.createElement('a');
	a.href = url;
	a.download = `lynox-chat-${new Date().toISOString().slice(0, 10)}.${ext}`;
	a.click();
	URL.revokeObjectURL(url);
}

export function newChat() {
	// Thread persists in DB — just detach from current session
	cancelLostPromptRecheck();
	messages = [];
	sessionId = null;
	isStreaming = false;
	streamingActivity = 'idle';
	streamingToolName = null;
	streamingToolPhase = null;
	pendingPermission = null;
	pendingTabsPrompt = null;
	pendingSecretPrompt = null;
	pendingMailConnect = null;
	pendingTestQuestion = null;
	pendingChangeset = null;
	rollbackStopped = null;
	changesetLoading = false;
	skipExtraction = false;
	threadContained = false;
	threadContainedUnknown = null;
	threadFloorTier = null;
	allowedTargets = new Set();
	linkPolicy = { links: 'checked', allowed: allowedTargets };
	threadReadRefusal = null;
	containedOrigin = null;
	containedPrefillText = null;
	wayBackOrigin = null;
	wayBackPrefillText = null;
	chatError = null;
	// Detach the interrupted-run banner too — it belongs to the thread we just
	// left, not the empty new chat (the state otherwise leaks across as a stale
	// "run interrupted" warning on a chat that never ran anything).
	runInterrupted = null;
	messageQueue = [];
	sessionModel = null;
	sessionTier = null;
	pendingModel = null; // no stickiness — the next new chat starts at default_tier
	contextBudget = null;
	// The compaction offer belongs to the thread we just left, exactly like
	// `runInterrupted` above. It is a ONE-SHOT engine event (`compaction_offer`)
	// and was only ever cleared by `context_compacted` or a manual `compactNow` —
	// so once any thread crossed the prepare threshold, the offer bar rendered on
	// every subsequent new chat until a page reload, because its render condition
	// is `compactionOffer !== null` and nothing on the new-chat path reset it.
	compactionOffer = null;
	// Thread-scoped: a count of what is waiting in the PREVIOUS conversation is exactly
	// the wrong thing to leave on screen. Re-fetched by `resumeThread` for the new one.
	threadPending = 0;
	// Same class as `compactionOffer`: `retryStatus` renders UNGATED in ChatView
	// (`{#if retryStatus}`) and was only cleared at the top of `_executeRun`, so a
	// thread left mid-retry showed "attempt 2/3" / "busy" on the fresh chat until
	// the next send.
	retryStatus = null;
	runStartedAt = null;
	runPromptCount = 0;
	clearContext();
	persistChatNow();
}

/**
 * How many durable-knowledge writes from THIS thread are still waiting for review.
 *
 * The inline chip is client-only by design — the raw wording of a queued write must never be
 * re-injected on a resume — so a reload loses it and the entries go invisible in the place
 * they were made. The global queue badge answers "there is something, somewhere"; after
 * coming back to one conversation the question is "is anything from HERE waiting", and that
 * is a different one.
 *
 * Count only. The wording stays server-side until a human has reviewed it, which is the whole
 * reason those entries are queued.
 */
let threadPending = $state(0);

export function getThreadPendingCount(): number {
	return threadPending;
}

/** Numbers each count request; only the latest one may set the count. */
let threadPendingAsked = 0;

export async function refreshThreadPendingCount(): Promise<void> {
	const sid = sessionId;
	const asked = ++threadPendingAsked;
	// Guarded against a stale response: the fetch below may resolve when the user is already
	// in another conversation, or after a later request for this one has answered (two writes
	// queued in one turn ask twice). Either older answer is the wrong thing to show.
	const set = (n: number): void => { if (asked === threadPendingAsked && sessionId === sid) threadPending = n; };
	if (!sid) { set(0); return; }
	// A request that fails leaves the count as it is. Opening a chat resets it before asking,
	// so a failure there still shows nothing; during a turn it keeps the count the line had.
	try {
		const res = await fetch(`${getApiBase()}/knowledge/queue/count?thread=${encodeURIComponent(sid)}`);
		if (!res.ok) return;
		const body = (await res.json()) as { pendingCount?: number };
		set(typeof body.pendingCount === 'number' ? body.pendingCount : 0);
	} catch {
		// Kept as it is; see above.
	}
}

export function getSessionId() {
	return sessionId;
}

/** Set the tier the next new chat will run on (composer model picker). Ignored
 *  once a session exists — a new pick on a live thread goes through
 *  {@link repickSessionModel} instead (D18 reverses D1). */
export function setPendingModel(tier: string | null): void {
	if (sessionId) return;
	pendingModel = tier;
}

/** Re-pick the model tier of the CURRENT live/historical thread — the mid-thread
 *  control (§5.1b, "continue a historical chat on another
 *  model"). PATCHes /api/sessions/:id/model; on success the live session swaps and
 *  the thread row is persisted as a 'user' pick (sticky on resume). Returns a
 *  discriminated result so the caller can surface the downgrade-overflow refusal
 *  (422) as actionable copy. Refuses locally when there is no session yet or a run
 *  is streaming (the server 409s the latter regardless — this is just fast-path UX). */
export async function repickSessionModel(tier: string): Promise<
	| { ok: true; model: string }
	| { ok: false; reason: 'busy' | 'no_session' | 'error' }
	| { ok: false; reason: 'overflow'; targetTier: string; occupancy: number; window: number }
> {
	if (!sessionId) return { ok: false, reason: 'no_session' };
	if (isStreaming) return { ok: false, reason: 'busy' };
	const sid = sessionId;
	const repick = (): Promise<Response> => fetch(`${getApiBase()}/sessions/${sid}/model`, {
		method: 'PATCH',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ tier }),
	});
	try {
		let res = await repick();
		// The server no longer holds this chat's session (dropped while idle, or a restart), as on
		// a page reloaded long after: open it again for this chat, as a run does, and ask once more.
		if (res.status === 404) {
			const reopened = await fetch(`${getApiBase()}/sessions`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ threadId: sid }),
			});
			if (!reopened.ok || sessionId !== sid) return { ok: false, reason: 'error' };
			res = await repick();
		}
		if (res.ok) {
			const data = (await res.json()) as { model?: string; modelId?: string };
			// `model` is the resolved (clamped) TIER; `modelId` is the concrete
			// model-id. Keep sessionModel a model-id (consistent with the turn_end
			// frame + the StatusBar tooltip) and sessionTier the tier (drives the
			// per-thread control). Falling back to the tier only if modelId is absent.
			// Only on the chat it was asked for: the user may have switched chats meanwhile.
			if (data.model && sessionId === sid) {
				sessionTier = data.model;
				sessionModel = data.modelId ?? data.model;
			}
			return { ok: true, model: data.model ?? tier };
		}
		if (res.status === 422) {
			const data = (await res.json()) as { targetTier?: string; occupancy?: number; window?: number };
			return { ok: false, reason: 'overflow', targetTier: data.targetTier ?? tier, occupancy: data.occupancy ?? 0, window: data.window ?? 0 };
		}
		if (res.status === 409) return { ok: false, reason: 'busy' };
		return { ok: false, reason: 'error' };
	} catch {
		return { ok: false, reason: 'error' };
	}
}

let _resumeGeneration = 0;
let _resumeController: AbortController | null = null;

export function getRunInterrupted(): { runId: string } | null {
	return runInterrupted;
}

/** Ack an interrupted run (clear the registry row so the nav dot + banner
 * disappear). The run is already dead — there is no cross-restart resume. */
export async function dismissInterruptedRun(): Promise<void> {
	const runId = runInterrupted?.runId;
	runInterrupted = null;
	if (!runId) return;
	try { await fetch(`${getApiBase()}/runs/${runId}`, { method: 'DELETE' }); } catch { /* best-effort ack */ }
}

/** Retry an interrupted run: ack the dead one, then re-send the last user turn
 * as a fresh run (there is no cross-restart resume — the partial output stays
 * in the transcript as history). */
export async function retryInterruptedRun(): Promise<void> {
	// Before the dismiss: a blocked send would otherwise take the banner and its Retry with it.
	if (sendBlockedByReview()) return;
	let lastUserText = '';
	let lastUserKey: string | undefined;
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i];
		// A held message was never sent: it is not the interrupted turn, and its tap sends it.
		if (m && m.role === 'user' && m.content && m.held !== true) { lastUserText = m.content; lastUserKey = m.turnKey; break; }
	}
	// Asked before the dismiss: a waiting question (or a live run, or no answer from the server)
	// keeps the banner and its Retry, and nothing is sent. The chat is checked after each await,
	// so the retry never goes into a chat opened meanwhile.
	const sid = sessionId;
	if (lastUserText && !await askBeforeResend({ sayTurnStarted: true })) return;
	await dismissInterruptedRun();
	if (sessionId !== sid) return;
	// The same message sent again: with its key, when it was sent with one.
	if (lastUserText) await sendMessage(lastUserText, undefined, undefined, lastUserKey !== undefined ? { turnKey: lastUserKey } : undefined);
}

/**
 * Re-attach to a live run's resumable event stream after a reload/thread-switch
 * (Tier 2). The transcript already shows the run's persisted turns up to
 * `since` (= lastPersistedSeq, read atomically with the transcript); this
 * replays buffered events strictly newer than `since` and live-tails the rest,
 * so the in-flight turn streams in without re-running the task and without
 * double-rendering anything the transcript already showed (AC2/AC3).
 *
 * The assistant placeholder is created LAZILY on the first content event, so an
 * already-finished run (404 / immediate `done`) or an awaiting-input run (no
 * events until the user answers) never leaves an empty bubble.
 */
/**
 * After a re-attach that found its run already ended: the turns queued in this opening go once
 * the review is asked for. Only an answer from the server says no review holds them; an open one
 * holds them in the drain. The run a turn was queued behind drains nothing here: the thread was
 * opened again since.
 */
function drainAfterReattach(gen: number): void {
	if (gen !== _resumeGeneration) return;
	void fetchChangeset().then((answered) => { if (answered && gen === _resumeGeneration) drainQueueSoon(100); });
}

/** How long to wait between asks whether a run a re-attach lost hold of still runs. */
const RUN_END_POLL_MS = 2000;
/** How often it is asked, at most (six minutes, as the busy wait); then the turn waits for the user. */
const RUN_END_MAX_ASKS = 180;
/** The wait for a run's end in progress, by opening, stream and run: one at a time. */
let _runEndWait: string | null = null;

/**
 * The run was still going when the wait ran out: the turns queued in this opening are marked
 * failed, for a tap to send again, as the busy wait leaves a turn after its six minutes. A turn
 * without its bubble on screen gets one.
 */
function failWaitingTurns(): void {
	const waiting = messageQueue;
	messageQueue = [];
	for (const q of waiting) {
		const m = messages.find((x) => x.role === 'user' && x.queueId === q.id);
		if (m) {
			m.queued = false;
			m.failed = true;
		} else {
			// The opening showed the server's transcript, without the waiting bubble: it comes
			// back, failed, so the turn is not dropped unseen.
			messages.push({ role: 'user', content: q.task, failed: true, ...(q.runOptions?.typed === true ? { typed: true } : {}), ...(q.runOptions?.context ? { context: q.runOptions.context } : {}), ...(q.turnKey !== undefined ? { turnKey: q.turnKey } : {}) });
		}
	}
	persistChatNow();
}

/**
 * A re-attach let go of its run before the run ended: the stream dropped, could not be reached,
 * or its reading was refused. The run may still go on on the server, so a turn queued in this
 * opening waits for its end: sent earlier, the server would answer busy. The registry is asked
 * for six minutes at most (then the turns are failed, for a tap), until the run is no longer in it (or no longer running), then the turns go as after a re-attach that found its run
 * ended (the review is asked for first). An unanswered ask is asked again. It stops when the
 * thread is left or opened again, a run of this chat starts (that run drains the queue), or
 * nothing waits any more.
 */
function drainWhenRunEnds(runId: string, gen: number): void {
	const epoch = streamEpoch;
	const key = `${gen}:${epoch}:${runId}`;
	if (_runEndWait === key) return; // one wait per opening, stream and run
	_runEndWait = key;
	let asks = 0;
	const current = (): boolean => _runEndWait === key && gen === _resumeGeneration && streamEpoch === epoch && !isStreaming && messageQueue.length > 0;
	const stop = (): void => { if (_runEndWait === key) _runEndWait = null; };
	const ask = async (): Promise<void> => {
		if (!current()) { stop(); return; }
		if (++asks > RUN_END_MAX_ASKS) { stop(); failWaitingTurns(); return; }
		let ended = false;
		try {
			const res = await fetch(`${getApiBase()}/runs/active`);
			if (res.ok) {
				const runs = ((await res.json()) as { runs?: unknown } | null)?.runs;
				// Only a running or answer-awaiting run goes on: one a restart left `interrupted`
				// stays listed but runs no more.
				ended = Array.isArray(runs) && !runs.some((r) => {
					if (typeof r !== 'object' || r === null) return false;
					const { runId: id, status } = r as { runId?: unknown; status?: unknown };
					return id === runId && (status === 'running' || status === 'awaiting_input');
				});
			}
		} catch { /* not answered: asked again */ }
		if (!current()) { stop(); return; }
		if (ended) { stop(); drainAfterReattach(gen); return; }
		setTimeout(() => { void ask(); }, RUN_END_POLL_MS);
	};
	void ask();
}

/**
 * How a re-attach that did not take over the stream ended: `let-go` when the stream could not be
 * reached or its reading was refused (the run may still go on), `other` otherwise.
 */
async function reattachRun(threadId: string, runId: string, since: number, gen: number): Promise<'let-go' | 'other'> {
	// userIdx for handleSSEEvent's error path = the last user message.
	let userIdx = -1;
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i]?.role === 'user') { userIdx = i; break; }
	}

	let assistantIdx = -1;
	const ensureAssistant = (): void => {
		if (assistantIdx >= 0) return;
		messages.push({ role: 'assistant', content: '' });
		assistantIdx = messages.length - 1;
	};
	// The stream writes by index into the chat open now, so it is only this re-attach's while that
	// chat is still its thread. A newer resume changes the generation; a new chat does not, it only
	// clears the session, and a send there takes the same indices. Bound to the session open at
	// the call, and only if that is the run's thread: a caller may have awaited since it checked,
	// and a new chat with a send in that window has a session of its own. Compared without case,
	// as the server keeps the id of a UUID link in lower case.
	const boundSid = sessionId !== null && sessionId.toLowerCase() === threadId.toLowerCase() ? sessionId : null;
	const bound = (): boolean => gen === _resumeGeneration && boundSid !== null && sessionId === boundSid;

	let res: Response;
	try {
		res = await fetch(`${getApiBase()}/runs/${encodeURIComponent(runId)}/stream?since=${since}`);
	} catch {
		// Network drop — nav poll still reflects the run; user can reload. A turn queued here
		// waits for the run's end.
		drainWhenRunEnds(runId, gen);
		return 'let-go';
	}
	// Refused (register 1112): the live part is not this reader's; say so, the transcript stays.
	const refused = res.ok ? null : await containedReadKey(res);
	if (refused !== null) { if (bound()) threadReadRefusal = refused; drainWhenRunEnds(runId, gen); return 'let-go'; }
	// 404 = the run completed between the transcript read and this re-attach
	// (benign race) — the transcript already has it; nothing to stream. It may have contained
	// the chat after the thread was read, so read again.
	if (!res.ok || !res.body) { runEnded(null); signalRunEnded(); drainAfterReattach(gen); return 'other'; }
	if (!bound()) { try { await res.body.cancel(); } catch { /* */ } return 'other'; }

	const myEpoch = ++streamEpoch;
	isStreaming = true;
	containedAtRunStart = threadContained;
	isReattached = true;
	lastAppliedSeq = since;
	streamingActivity = 'thinking';

	const reader = res.body.getReader();
	const decoder = new TextDecoder();
	let buf = '';
	// True only when the stream ended with the buffer's terminal `done` (run
	// complete). On a drop/supersede this stays false so the finally does NOT
	// auto-reconcile-then-reattach — that could spin against a still-live run;
	// the nav poll + the next user action recover instead.
	let completedNormally = false;
	try {
		let outerDone = false;
		while (!outerDone) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!bound()) break; // superseded by a newer resume, or a new chat was started
			buf += decoder.decode(value, { stream: true });
			const lines = buf.split('\n');
			buf = lines.pop() ?? '';
			let eventType = '';
			let eventSeq = 0;
			for (const line of lines) {
				if (line.startsWith('id: ')) {
					const s = parseInt(line.slice(4), 10);
					if (Number.isFinite(s)) eventSeq = s;
				} else if (line.startsWith('event: ')) {
					eventType = line.slice(7);
				} else if (line.startsWith('data: ') && eventType) {
					if (eventType === 'done') {
						// This reader does not hand `done` on: a blocked run's toast is raised here, with
						// its reason, since which note the reconcile below adopts is not known yet.
						if (assistantIdx >= 0) raiseBlockedToast(messages[assistantIdx], false);
						outerDone = true; completedNormally = true; eventType = ''; continue;
					}
					if (eventType === 'heartbeat') { lastEventAt = Date.now(); eventType = ''; eventSeq = 0; continue; }
					try {
						const data = JSON.parse(line.slice(6)) as Record<string, unknown>;
						ensureAssistant();
						// An `error` here does not settle the turn, as in `_executeRun`. This
						// stream ends with `done` whenever the run ends, however it ended, and
						// the reconcile below then adopts the persisted transcript — which
						// carries a failure note where the run persisted one (the toast and
						// banner raised in the call below report the event either way).
						// Settling on the event would mark a turn that is still running as
						// failed and drop its bubble mid-stream.
						handleSSEEvent(eventType, data, assistantIdx, userIdx, { deferErrorDisposition: true, threadId: boundSid ?? threadId });
						if (eventSeq > 0) lastAppliedSeq = eventSeq;
					} catch { /* skip malformed */ }
					eventType = '';
					eventSeq = 0;
				}
			}
		}
	} catch {
		// Re-attach stream dropped — leave what streamed in place; the nav poll
		// keeps reflecting the run and a further reload re-attaches again.
	} finally {
		try { await reader.cancel(); } catch { /* already closed */ }
		// Only clear the shared streaming state if we are STILL its owner — a
		// fresh send (_executeRun) or a newer re-attach bumps streamEpoch and
		// takes ownership, and must not have its activity bar switched off by
		// this finally. Same idea as the gen guard, but covers a same-thread
		// fresh send (which does NOT bump _resumeGeneration).
		// The run may have contained the chat, and this finally runs on done, a stop and an
		// error alike. After a dropped stream it reads too early: the run may still be going.
		// runEnded reads the chat open now, so a switch in between is harmless there. The answer
		// is read by index: after a new chat the index points into that chat, so neither the
		// answer nor the empty placeholder below is this re-attach's then.
		const owned = bound();
		const answer = owned && assistantIdx >= 0 ? messages[assistantIdx] ?? null : null;
		if (streamEpoch === myEpoch) {
			isReattached = false;
			endStreaming(answer);
			streamingActivity = 'idle';
			streamingToolName = null;
			streamingToolPhase = null;
		} else {
			runEnded(answer);
		}
		// Drop an empty placeholder (run had already finished / produced nothing).
		if (owned && assistantIdx >= 0 && !messages[assistantIdx]?.content && !messages[assistantIdx]?.blocks?.length) {
			messages.splice(assistantIdx, 1);
		}
		// Reconcile to the AUTHORITATIVE persisted transcript once the re-attach
		// ends and we still own the view. The re-attach replayed buffered stream
		// events for immediacy but cannot carry the run's terminal `done.usage`
		// (authoritative per-run cost — replayed turn_end events would otherwise
		// inflate the footer 3-6x), the fail-closed `done.result` reason, or the
		// post-run changeset signal. The persisted message carries the correct
		// usage + any failure note; re-fetch it and surface a pending changeset.
		if (completedNormally && streamEpoch === myEpoch && owned) {
			await reconcileThread();
			await fetchChangeset();
			// Drain a send-queue entry typed mid-re-attach. The resumeThread
			// comment above ("the queued turn drains after it") assumes THIS
			// finally drains it — but it never did, so a message typed while a
			// resumed run streamed sat in the queue forever. Mirror the
			// normal-path drain at the end of `_runTurn`; a changeset the resumed
			// run left to review holds it (`drainQueueSoon`). A thread opened meanwhile has its
			// own queue and review, and so has a new chat started during the reads above: not this
			// re-attach's to drain.
			if (bound()) drainQueueSoon(100);
		} else if (!completedNormally && streamEpoch === myEpoch && owned) {
			// The stream ended without its `done`: the run may still be going.
			drainWhenRunEnds(runId, gen);
		}
		persistChat();
	}
	return 'other';
}

/**
 * Prepare a server transcript for display before it replaces the local copy.
 * The server persists the agent's RAW output, so a turn whose model wrote a
 * `<follow_ups>` / bare-JSON trailer still carries it in its content — rendering
 * it verbatim leaks that JSON into the bubble. Strip it (no pills from it), then
 * take the pills from a `suggest_follow_ups` tool call on the last assistant
 * turn, the only place they come from. Shared by BOTH
 * adopt paths (resumeThread + reconcileThread) — reconcile used to skip it, so a
 * settled shorter (#4-merged) transcript adopted on mount leaked the trailer.
 */
function hydrateServerTranscript(serverMessages: ChatMessage[]): void {
	stripFollowUpsFromHistory(serverMessages);
	for (let i = serverMessages.length - 1; i >= 0; i -= 1) {
		const m = serverMessages[i];
		if (!m || m.role !== 'assistant') continue;
		const fu = followUpsFromToolCalls(m.toolCalls);
		if (fu.length > 0) m.followUps = fu;
		break; // only the last assistant turn carries the current pills
	}
}

export async function resumeThread(threadId: string): Promise<void> {
	// Race-condition guard: if another resumeThread call starts, this one aborts
	const gen = ++_resumeGeneration;
	// Cancel previous in-flight requests
	_resumeController?.abort();
	const controller = new AbortController();
	_resumeController = controller;

	// Hydrate from per-thread local persistence FIRST so the UI doesn't
	// blink empty while the server fetch runs — and so we never end up
	// with an empty chat if the fetch is slow/failing.
	const localMessages = loadPersistedThread(threadId);
	messages = localMessages;
	_hydratedLocal = messages;
	sessionId = threadId;
	chatError = null;
	cancelLostPromptRecheck();
	isStreaming = false;
	streamingActivity = 'idle';
	streamingToolName = null;
	streamingToolPhase = null;
	pendingPermission = null;
	pendingTabsPrompt = null;
	// Without this reset, a secret prompt persisted from thread A would
	// leak into the new visible PromptAnchor in thread B (newChat resets
	// it; resumeThread originally didn't because no surface rendered it
	// independently). See PR #236 review.
	pendingSecretPrompt = null;
	pendingMailConnect = null;
	pendingTestQuestion = null;
	pendingChangeset = null;
	rollbackStopped = null;
	changesetLoading = false;
	skipExtraction = false;
	threadContained = false;
	threadContainedUnknown = null;
	threadFloorTier = null;
	allowedTargets = new Set();
	linkPolicy = { links: 'checked', allowed: allowedTargets };
	threadReadRefusal = null;
	containedOrigin = null;
	containedPrefillText = null;
	wayBackOrigin = readOrigin(threadId);
	wayBackPrefillText = null;
	// Restore any pending send-queue for this thread (durable across reload).
	messageQueue = loadPersistedQueue(threadId);
	// Restore the deferred-follow-ups tray for this thread (durable across reload).
	// Reconcile restored bubbles: a `queued` bubble with no matching live queue
	// entry (file-bearing — not persisted — or lost before the flush) is marked
	// `failed` so the user can re-send instead of staring at a pill that will
	// never go through.
	{
		const liveIds = new Set(messageQueue.map((q) => q.id));
		for (const m of messages) {
			if (m.queued && (m.queueId === undefined || !liveIds.has(m.queueId))) {
				m.queued = false;
				m.failed = true;
			}
		}
	}
	contextBudget = null;
	// Same reason as in `newChat()`: these are the LEFT thread's state. Without
	// them, switching into a thread that never compacted still showed its bar,
	// and a retry banner followed the user across threads.
	compactionOffer = null;
	// Thread-scoped: a count of what is waiting in the PREVIOUS conversation is exactly
	// the wrong thing to leave on screen. Re-fetched by `resumeThread` for the new one.
	threadPending = 0;
	retryStatus = null;
	runStartedAt = null;
	runPromptCount = 0;
	runInterrupted = null;
	clearContext();
	persistChatNow();

	// The thread's live run, captured from the messages endpoint (atomic with
	// the transcript) and consumed after checkPendingPrompt to re-attach.
	let resumeActiveRun: { runId: string; status: string; lastPersistedSeq: number; clientKey?: unknown } | null = null;
	// True only when we adopted the server transcript (not the kept-local copy);
	// the re-attach `since` aligns to the server transcript, so we re-attach only
	// in that case to avoid a local/server seq mismatch.
	let adoptedServer = false;

	try {
		// Create backend session from persisted thread
		const res = await fetch(`${getApiBase()}/sessions`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ threadId }),
			signal: controller.signal,
		});
		if (gen !== _resumeGeneration) return; // superseded by newer click
		if (res.status === 410) {
			// Deleted, here or elsewhere: open a new chat instead, say why, and drop the saved copy.
			newChat();
			forgetDeletedThread(threadId);
			chatError = t('chat.error_thread_deleted');
			return;
		}
		// Not this reader's chat to read (register 1112, ux U-091): the reason instead of the chat,
		// no copy this page kept of it, and the next message starts a new chat.
		const openRefused = res.status === 403 ? await containedReadKey(res) : null;
		if (gen !== _resumeGeneration) return;
		if (openRefused !== null) {
			newChat();
			dropPersistedThread(threadId);
			threadReadRefusal = openRefused;
			return;
		}
		if (!res.ok) {
			// The server responded with an error status (not a dropped
			// connection) — opening the conversation failed. Don't blame the
			// user's internet; point at the recovery that actually works (a
			// reload uses the GET messages path, which sidesteps the resume
			// session-open). The fetch-rejected case (real connectivity loss)
			// still falls through to the catch → error_connection.
			chatError = t('chat.error_open_thread');
			return;
		}
		const data = (await res.json()) as { sessionId: string; model?: string; contextWindow?: number };
		sessionId = data.sessionId;
		if (data.model) { sessionModel = data.model; sessionTier = data.model; }
		if (data.contextWindow) contextWindow = data.contextWindow;

		// Load thread metadata (extraction flag). `threadId` can originate from a
		// notification deep-link (`/app?thread=…`), so encode it into the path —
		// consistent with the service worker, and defensive even though it's
		// same-origin + single-tenant.
		const encThreadId = encodeURIComponent(threadId);
		const threadRes = await fetch(`${getApiBase()}/threads/${encThreadId}`, {
			signal: controller.signal,
		});
		if (gen !== _resumeGeneration) return;
		if (threadRes.ok) {
			// thread is null for an old/missing thread (server now returns 200 +
			// threadMissing instead of 404) — guard before reading.
			const threadData = (await threadRes.json()) as { thread: { skip_extraction: number; contained?: boolean; contained_unknown?: unknown; floor_tier?: unknown } | null };
			if (threadData.thread) {
				skipExtraction = !!threadData.thread.skip_extraction;
				threadContained = threadData.thread.contained === true;
				threadContainedUnknown = threadContained ? readContainedUnknown(threadData.thread.contained_unknown) : null;
				threadFloorTier = threadContained && threadData.thread.floor_tier === 'balanced' ? 'balanced' : null;
			}
		}

		// Load messages for display
		const msgRes = await fetch(`${getApiBase()}/threads/${encThreadId}/messages`, {
			signal: controller.signal,
		});
		if (gen !== _resumeGeneration) return; // superseded by newer click
		// Not this reader's to read: no history, the reason instead (register 1112). A copy this
		// page kept from before is not shown either.
		const refused = msgRes.ok ? null : await containedReadKey(msgRes);
		if (gen !== _resumeGeneration) return;
		if (refused !== null) {
			threadReadRefusal = refused;
			messages = [];
			return;
		}
		if (msgRes.ok) {
			// Server returns RenderedMessage[] — already shaped for the UI
			// (tool_result carriers merged into preceding tool_use, safety
			// wrappers stripped, blocks[] interleaved). Map 1:1, then strip
			// agent-synthesized empty user bubbles so they don't render.
			interface ServerRenderedMessage {
				role: string;
				content: string;
				blocks?: ContentBlock[];
				toolCalls?: ToolCallInfo[];
				usage?: UsageInfo;
				note?: { code: string; detail?: string; approval?: { id: string; outcome: string }; budget?: BudgetNoteRef };
				client_key?: string;
				created_at?: string;
			}
			const msgData = (await msgRes.json()) as {
				messages: ServerRenderedMessage[];
				// Tier-2: the thread's live run, read atomically with the transcript
				// so `lastPersistedSeq` is exactly this transcript's durable boundary.
				activeRun?: { runId: string; status: string; lastPersistedSeq: number; clientKey?: unknown } | null;
				threadMissing?: boolean;
				allowedTargets?: Array<{ address: string; source: string }>;
				frames?: unknown;
			};
			// Old/deleted thread (or a transient tenant-scope race): the server
			// returns 200 + threadMissing instead of a 404 (which would land as
			// browser console noise). Keep whatever local snapshot exists — a
			// stale copy is recoverable, a wipe is not — and skip silently. No
			// misleading connection error for a thread that's simply gone.
			if (msgData.threadMissing) return;
			resumeActiveRun = msgData.activeRun ?? null;
			// Not a superseded load's: its targets would become links in the chat opened since.
			if (gen === _resumeGeneration) setAllowedTargets(targetSet(msgData.allowedTargets));
			// A failed send of a message and its later send show as one bubble (the later one).
			const serverMessages: ChatMessage[] = dropEmptyUserMessages(
				collapseKeyedRetries(msgData.messages).map((m) => {
					const cm: ChatMessage = {
						role: m.role === 'assistant' ? 'assistant' : 'user',
						content: m.content ?? '',
					};
					if (m.blocks && m.blocks.length > 0) cm.blocks = m.blocks;
					if (m.toolCalls && m.toolCalls.length > 0) cm.toolCalls = m.toolCalls;
					if (m.usage) cm.usage = m.usage;
					if (m.note) { cm.note = m.note; if (m.note.budget) learnBudgetAudience(); }
					if (m.role === 'user' && isChatRunClientKey(m.client_key)) cm.turnKey = m.client_key;
					if (m.created_at) cm.createdAt = m.created_at;
					// What the engine said of these messages, read after them; only this answer may.
					const frames = readFrames(msgData.frames);
					if (frames !== undefined) cm.frames = frames;
					return cm;
				}),
			);
			// Strip the raw follow-up trailer + re-derive the pills before rendering
			// the server transcript (see hydrateServerTranscript).
			hydrateServerTranscript(serverMessages);
			// Server is authoritative once it returns, BUT: a mid-persist
			// window can return fewer messages than the local snapshot
			// (classic case: user sent a turn, navigated to /app/artifacts
			// before the run finished, came back here). If the server has
			// strictly fewer messages than what we already have locally,
			// keep the local copy — it probably contains the in-flight
			// user turn that the server hasn't persisted yet. Equal-or-more
			// means the server caught up; use it.
			//
			// Exception: a SETTLED thread (no active run) with no unpersisted
			// local message (`failed`/`queued`) whose server transcript is merely
			// SHORTER — the projection legitimately collapsed it, e.g. the #4
			// multi-step-turn merge. Without this, a thread cached with the old
			// (longer, fragmented) shape would never adopt the merged transcript,
			// so the fix wouldn't reach already-viewed threads. `failed`/`queued`
			// rows are local-only + unrecoverable, so their presence keeps local.
			// What is on screen, while it is still this resume's local copy: a turn that failed while
			// the transcript loaded marks (or puts back) its message there. In the browser `messages`
			// is a proxy over a copy of `localMessages`, so those marks are not in `localMessages`.
			const shown = messages === _hydratedLocal ? messages : localMessages;
			// A local message the server has by its key is not unpersisted.
			const runLive = liveRunOf(resumeActiveRun);
			const serverKeys = keysIn(serverMessages, runLive);
			const hasUnpersistedLocal = shown.some((m) => unpersistedLocal(m, serverKeys));
			// The shorter-transcript adoption must NOT fire while a turn is streaming: the
			// fetch above awaited a round-trip, and a turn sent in that window is in local
			// `messages` but not yet on the server (activeRun null, not failed/queued), so
			// adopting the shorter server list would wipe the in-flight user bubble +
			// placeholder. The `>=` path stays unguarded — a thread switch that legitimately
			// loads an equal-or-longer transcript is unaffected.
			if (serverMessages.length >= serverLength(shown, serverMessages, runLive)
				|| (!isStreaming && !resumeActiveRun && !hasUnpersistedLocal)) {
				// Server messages never carry chips — without this, adoption wipes a
				// pending-review chip at run end (the observed end-of-run flicker) and
				// loses it for good on a settled reload.
				carryKnowledgeWrites(localMessages, serverMessages);
				carryPlannedBulkRuns(localMessages, serverMessages);
				carryHeld(shown, serverMessages, runLive);
				messages = serverMessages;
				adoptedServer = true;
				// The carried chips cover what LOCAL storage remembered, but a reload
				// on another device (or after the local cache dropped the thread)
				// still started chip-less — the amber review chip only lived in the
				// SSE side-channel. Re-hydrate this thread's PENDING queue entries as
				// chips on the last message, so the keep/edit/discard decision happens
				// where the conversation happened. Client-only display state; the
				// wording never re-enters model context (the store field is
				// documentation-pinned to that).
				try {
					const qRes = await fetch(
						`${getApiBase()}/knowledge/queue?threadId=${encodeURIComponent(threadId)}`,
						{ signal: controller.signal },
					);
					if (gen !== _resumeGeneration) return;
					if (qRes.ok) {
						const qData = await qRes.json() as { entries?: unknown };
						// Guard again AFTER the body read: an abort between the header
						// and here lets the continuation run after a newer resume
						// started — without it, this thread's chips land on the
						// OTHER thread's transcript (review F3).
						if (gen !== _resumeGeneration) return;
						if (Array.isArray(qData.entries) && qData.entries.length > 0) {
							const chips = queueEntriesToChips(allKnowledgeWrites(messages), qData.entries);
							// Chips render ONLY on assistant messages (review F1): a
							// transcript ending on a user turn (interrupted run) must
							// anchor on the last ASSISTANT message, not messages[-1].
							const anchor = anchorKnowledgeChips(messages);
							if (chips.length > 0 && anchor) addKnowledgeChips(anchor, chips);
						}
					}
				} catch {
					// Best-effort: the queue hub remains the authoritative surface.
				}
			}
		}

		persistChatNow();

		// Check for a pending prompt that survived a disconnect/refresh
		if (gen === _resumeGeneration) {
			await checkPendingPrompt();
		}

		// Re-attach to a live run (Tier 2): replay-then-tail the in-flight
		// activity so a reload mid-run keeps showing the agent working instead of
		// going blind. Only when we adopted the SERVER transcript — its
		// `lastPersistedSeq` aligns to that exact transcript, so the replay has no
		// gap and no double-render (AC2/AC3). An `interrupted` run (engine
		// restarted mid-run) gets a Retry banner instead — there is no resume.
		let reattaching = false;
		if (gen === _resumeGeneration && resumeActiveRun && adoptedServer) {
			if (resumeActiveRun.status === 'interrupted') {
				runInterrupted = { runId: resumeActiveRun.runId };
			} else if (
				(resumeActiveRun.status === 'running' || resumeActiveRun.status === 'awaiting_input') &&
				!isStreaming
			) {
				reattaching = true;
				void reattachRun(threadId, resumeActiveRun.runId, resumeActiveRun.lastPersistedSeq, gen);
			}
		}

		// Drain a restored send-queue: a turn typed while the previous session
		// streamed, then carried across a reload. Only when this resume is still
		// current, the thread is idle, there's no pending prompt blocking, and
		// we're not re-attaching to a live run (the queued turn drains after it).
		// A review the server holds was not shown before the reload: it is asked for first, and
		// the turn waits for it. Without an answer the turn stays queued.
		if (gen === _resumeGeneration && !isStreaming && !reattaching && messageQueue.length > 0) {
			void fetchChangeset().then((answered) => { if (answered && gen === _resumeGeneration) drainQueueSoon(100); });
		}
		// The chip that announced any queued write in this thread is client-only and did not
		// survive the reload, so ask the server what is still waiting HERE.
		void refreshThreadPendingCount();
	} catch (err: unknown) {
		// Silently ignore abort errors from superseded requests
		if (err instanceof DOMException && err.name === 'AbortError') return;
		chatError = t('chat.error_connection');
	}
}

/**
 * Lightweight reconciliation: if there's an active thread and we're NOT
 * currently streaming, refetch the canonical message list from the server
 * and swap it in when it's at least as long as the local snapshot.
 *
 * Why this exists (F13, demo-walk hardening): when the user
 * navigates away from /app mid-stream (e.g. clicks Settings), ChatView
 * unmounts + the SSE listener is torn down. The engine finishes the run
 * server-side, persists the assistant message to history, and bills the
 * user — but the in-memory `messages` array still holds the empty
 * assistant placeholder from before the disconnect. On return to /app,
 * ChatView re-mounts against the stale store and the reader sees their
 * own prompt + an empty "AI" reply, even though History → expand run
 * shows the full response. Reads as "I got charged but no answer", the
 * exact HN-comment pattern we want to avoid on launch day.
 *
 * Distinct from `resumeThread`:
 *   - Doesn't reset activity / pending prompts / streaming flags
 *   - Doesn't create a new backend session
 *   - Bails out if a stream is in flight (the live stream is authoritative)
 *   - Same merge rule: only swap when server >= local (mid-persist guard)
 *
 * Safe to call on every ChatView mount — additive, no SSE-lifecycle change.
 */
/**
 * After a reload the chat holds its id (kept in this browser) but not its tier: no session was
 * opened, the transcript was only read back, so nothing set the tier and the model row and picker
 * stayed hidden. The thread's record says the tier it runs on (`run_tier`: the stored pick held to
 * today's ceiling as a resume would; not the stored pick as asked). Read
 * only while the tier is unknown, and kept only if the same chat is still open and nothing set a
 * tier meanwhile.
 */
async function restoreThreadTier(sid: string): Promise<void> {
	if (sessionTier !== null) return;
	const res = await fetch(`${getApiBase()}/threads/${encodeURIComponent(sid)}`).catch(() => null);
	if (!res?.ok) return;
	const data = (await res.json().catch(() => null)) as { thread?: { run_tier?: unknown } | null } | null;
	// Checked once the whole answer is in: the user may have switched chats, or a session set the tier.
	if (sessionId !== sid || sessionTier !== null) return;
	const tier = data?.thread?.run_tier;
	if (typeof tier === 'string' && tier !== '') sessionTier = tier;
}

export async function reconcileThread(): Promise<void> {
	const tid = sessionId;
	if (!tid) return;
	// Some ends of a run arrive here (a re-attach that found no live run, the offline probe, a
	// run answered in the drop window, a mount), and the run may have contained the chat. Not
	// every end does: the server's refusal stays the enforcement, this only keeps the switch honest.
	runEnded(null);
	void restoreThreadTier(tid);
	if (isStreaming) return;
	try {
		const res = await fetch(`${getApiBase()}/threads/${tid}/messages`);
		if (!res.ok) return;
		interface ServerRenderedMessage {
			role: string;
			content: string;
			blocks?: ContentBlock[];
			toolCalls?: ToolCallInfo[];
			usage?: UsageInfo;
			note?: { code: string; detail?: string; approval?: { id: string; outcome: string }; budget?: BudgetNoteRef };
			client_key?: string;
			created_at?: string;
		}
		const data = (await res.json()) as {
			messages: ServerRenderedMessage[];
			activeRun?: { runId: string; status: string; lastPersistedSeq: number; clientKey?: unknown } | null;
			threadMissing?: boolean;
			frames?: unknown;
		};
		// Missing/old thread returns 200 + threadMissing — never overwrite the
		// local snapshot with the empty server transcript.
		if (data.threadMissing) return;
		// A failed send of a message and its later send show as one bubble (the later one).
		const serverMessages: ChatMessage[] = dropEmptyUserMessages(
			collapseKeyedRetries(data.messages).map((m) => {
				const cm: ChatMessage = {
					role: m.role === 'assistant' ? 'assistant' : 'user',
					content: m.content ?? '',
				};
				if (m.blocks && m.blocks.length > 0) cm.blocks = m.blocks;
				if (m.toolCalls && m.toolCalls.length > 0) cm.toolCalls = m.toolCalls;
				if (m.usage) cm.usage = m.usage;
				if (m.note) { cm.note = m.note; if (m.note.budget) learnBudgetAudience(); }
				if (m.role === 'user' && isChatRunClientKey(m.client_key)) cm.turnKey = m.client_key;
				if (m.created_at) cm.createdAt = m.created_at;
				// What the engine said of these messages, read after them; only this answer may.
				const frames = readFrames(data.frames);
				if (frames !== undefined) cm.frames = frames;
				return cm;
			}),
		);
		// Strip the raw follow-up trailer + re-derive pills, exactly as
		// resumeThread does — reconcile adopts the same server transcript and must
		// not leak the raw JSON / drop the pills when it swaps in a settled thread.
		hydrateServerTranscript(serverMessages);
		// Mirror resumeThread's mid-persist guard: only swap when the server
		// has caught up to the local snapshot. A shorter server list means a
		// turn is still being persisted; keep local until it lands.
		// AND only when the active thread hasn't changed since this fetch began
		// (`tid === sessionId`) — the same guard the activeRun re-attach below
		// already uses. Without it, a thread switch mid-fetch (a notification
		// deep-link `resumeThread`, or a manual click) would clobber the newly
		// opened thread's messages with the stale thread's server transcript.
		// Exception (mirrors resumeThread): a settled thread (no active run) with
		// no unpersisted local message adopts a merely-shorter server transcript
		// too, so a thread cached with the old fragmented shape picks up the #4
		// merged projection instead of staying stale forever.
		// A local message the server has by its key is not unpersisted.
		const runLive = liveRunOf(data.activeRun);
		const serverKeys = keysIn(serverMessages, runLive);
		const hasUnpersistedLocal = messages.some((m) => unpersistedLocal(m, serverKeys));
		let adopted = false;
		// RE-CHECK isStreaming HERE, not just at entry: the fetch above awaited a full
		// round-trip, during which the user may have sent a turn (tapped a follow-up pill
		// on remount). That turn is in local `messages` + streaming, but the server does
		// not know its run yet (activeRun null) and it is not failed/queued — so the
		// `(!data.activeRun && !hasUnpersistedLocal)` disjunct would adopt the shorter
		// server transcript and WIPE the just-sent user bubble + streaming placeholder.
		// Never adopt while a turn is in flight.
		if (tid === sessionId && !isStreaming
			&& (serverMessages.length >= serverLength(messages, serverMessages, runLive) || (!data.activeRun && !hasUnpersistedLocal))) {
			// Same carry-over as resumeThread — a reconcile on remount must not wipe
			// a pending-review chip either.
			carryKnowledgeWrites(messages, serverMessages);
			carryPlannedBulkRuns(messages, serverMessages);
			carryHeld(messages, serverMessages, runLive);
			messages = serverMessages;
			adopted = true;
			persistChatNow();
		}
		// A remount that lands here (rather than the full resumeThread path) must
		// also re-attach a live run, else the user stays blind to in-flight
		// activity until a full thread-switch. Same guards as resumeThread: only
		// on the adopted server transcript, not already streaming/re-attached.
		if (adopted && data.activeRun && tid === sessionId) {
			if (data.activeRun.status === 'interrupted') {
				runInterrupted = { runId: data.activeRun.runId };
			} else if (
				(data.activeRun.status === 'running' || data.activeRun.status === 'awaiting_input') &&
				!isStreaming && !isReattached
			) {
				void reattachRun(tid, data.activeRun.runId, data.activeRun.lastPersistedSeq, _resumeGeneration);
			}
		}
	} catch {
		// Network hiccup is non-fatal — the local snapshot is still readable
		// and the next user action (send / explicit resumeThread) will reconcile.
	}
}

