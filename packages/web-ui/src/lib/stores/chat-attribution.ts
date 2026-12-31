/**
 * Who did what: attributing a turn's tool activity to the main agent or to a
 * specific delegated sub-agent.
 *
 * The engine has always said so on the wire — every stream event carries
 * `agent`, and events forwarded from a child carry `subAgent` too — but the chat
 * store never read it. Child tool calls were pushed into the same
 * `msg.toolCalls` list as the main agent's, which makes the transcript not
 * merely incomplete but WRONG: work a sub-agent did is shown as the main
 * agent's. This module is where the client finally reads the attribution.
 *
 * Kept out of `chat.svelte.ts` because the interesting part is a reducer over
 * plain data, and a reducer is worth testing on its own.
 */

import type { BudgetNoteRef } from '../utils/budget-note.js';
import type { ToolOutcome } from '../utils/tool-call-label.js';

import { normalizeTier, type ModelTier } from '../contract/vocab.js';
import { containedReason, type ContainedRefusalReason } from './contained-way-out.js';

export interface ToolCallInfo {
	name: string;
	input: unknown;
	result?: string;
	status: 'running' | 'done' | 'error';
	/** The call returned, but the tool reported that it did not do what was asked (a soft
	 *  failure: a refusal, a failed check, a non-zero exit). Only on a `done` call. Live from the
	 *  event's `softFailure`; from the server after a reload. */
	unsuccessful?: true | undefined;
	/** Why the engine refused this call in a chat that only reads. Live only: a chat loaded from
	 *  the server does not carry it, and the bar above the input stands in for it there. */
	contained?: ContainedRefusalReason | undefined;
	/** `false` where the engine said a new chat would refuse this call the same (the event's
	 *  `wayOut`): no "plan in a new chat" button under it. Live only, like `contained`. */
	wayOut?: false | undefined;
}

/** One delegated child, as the UI tracks it. Mirrors the engine's `SpawnedSubAgent`. */
export interface SubAgentActivity {
	/** `<spawnId>:<index>` from the engine. The key everything is filed under. */
	id: string;
	/** Model-chosen label. Display only — two children may share it. */
	name: string;
	role?: string | undefined;
	model?: string | undefined;
	/** Resolved capability tier this child runs on (fast/balanced/deep). */
	tier?: ModelTier | undefined;
	/** True when the user chose "Run on balanced" and this child was clamped down from deep. */
	downgraded?: boolean | undefined;
	/** `refused`: the child ended its turn, but every tool call it made was refused because
	 *  the chat read data through a store connection (`refused` on `spawn_child_done`). */
	status: 'running' | 'done' | 'error' | 'refused';
	/** Wall-clock, filled in when the child finishes. */
	elapsedS?: number | undefined;
	/** What this child actually spent. Set on completion — including on failure,
	 *  since a child that died halfway still spent what it spent. */
	costUsd?: number | undefined;
	/** This child's own tool calls, in arrival order. Never the parent's. */
	toolCalls: ToolCallInfo[];
}

/** One `spawn_agent` batch. */
export interface SpawnProgress {
	spawnId: string;
	/** Children of this batch, in the order the engine announced them. */
	childIds: string[];
	elapsedS: number;
	/** Client clock at batch start — the fallback elapsed before the first heartbeat. */
	startedAt: number;
	/** What the engine reserved for this batch up front, before any child ran. */
	estimatedCostUSD?: number | undefined;
}

/**
 * The three wire event types whose payloads the reducers below consume.
 *
 * They live here for the same reason the reducers take raw payloads: the only
 * place they are used is `chat.svelte.ts`'s `switch`, which this repo's vitest
 * cannot import. A `case 'spawn_progres':` typo is a case that never runs and a
 * batch that never updates, and nothing in CI would notice. Exported as
 * constants, the strings sit in a module a test can read.
 *
 * They are an attestation of the wire, not a cross-repo check: nothing here can
 * see the engine's `StreamEvent` union. The pinning test states the literals so
 * a change to these values has to be a deliberate edit of a test.
 */
export const SPAWN_EVENT = 'spawn';
export const SPAWN_PROGRESS_EVENT = 'spawn_progress';
export const SPAWN_CHILD_DONE_EVENT = 'spawn_child_done';

/** Ordered blocks for interleaved rendering (text ↔ thinking ↔ tools ↔ spawns). */
export type ContentBlock =
	| { type: 'text'; text: string }
	| { type: 'thinking'; text: string; startedAt?: number; done?: boolean }
	| { type: 'tool_call'; index: number }
	/** A delegation, placed where it happened so the sub-agent panel renders in
	 *  chronological order instead of being pinned to a tool row. */
	| { type: 'spawn'; spawnId: string }
	/** The run ended with a sentence of lynox's own instead of a model reply (`done.notice`):
	 *  shown as a lynox note, without the AI mark. `code` is the note code it renders as. */
	| { type: 'notice'; code: string; text: string; budget?: BudgetNoteRef };

/**
 * The slice of a chat message this module owns.
 *
 * Two maps rather than one nested structure: a child event carries only
 * `subAgentId`, so filing it must not require first knowing which batch the
 * child belongs to. `spawns` holds the batch order for rendering; `subAgents`
 * is the flat index the reducer writes into.
 *
 * `toolCalls` and `blocks` are here too, and that is the point: the routing
 * decision — parent list or child list — must live in ONE function that owns
 * both outcomes. Split across a pure helper and a `case` in the store, a test
 * can green-light the helper while the store quietly keeps crediting children
 * to the main agent.
 */
export interface AttributionState {
	toolCalls?: ToolCallInfo[] | undefined;
	blocks?: ContentBlock[] | undefined;
	spawns?: Record<string, SpawnProgress> | undefined;
	subAgents?: Record<string, SubAgentActivity> | undefined;
}

/** Raw wire payload of a `tool_call` / `tool_result` event. */
export interface ToolEventData {
	name?: unknown;
	input?: unknown;
	result?: unknown;
	isError?: unknown;
	softFailure?: unknown;
	subAgent?: unknown;
	subAgentId?: unknown;
	contained?: unknown;
	wayOut?: unknown;
}

/** Where an event was filed. `dropped` means attributed to a child we do not know. */
export type Attribution = 'parent' | 'child' | 'dropped';

/** Wire shape of one child on the `spawn` event. */
export interface AnnouncedSubAgent {
	id: string;
	name: string;
	role?: string | undefined;
	model?: string | undefined;
	tier?: ModelTier | undefined;
	downgraded?: boolean | undefined;
}

/**
 * Read the announced children off a raw `spawn` payload.
 *
 * Strict on `id` and `name` (a child without them cannot be filed or shown) and
 * lenient on the rest. Length caps because both `name` and `model` originate
 * outside the client — the name is model-chosen, the model id can come from the
 * operator's `model_profiles` — and a 4 kB "name" would wreck the layout even
 * though Svelte escapes it.
 */
export function parseAnnouncedSubAgents(raw: unknown): AnnouncedSubAgent[] {
	if (!Array.isArray(raw)) return [];
	const out: AnnouncedSubAgent[] = [];
	for (const item of raw) {
		if (typeof item !== 'object' || item === null) continue;
		const { id, name, role, model, tier, downgraded } = item as Record<string, unknown>;
		if (typeof id !== 'string' || id.length === 0) continue;
		if (typeof name !== 'string' || name.length === 0) continue;
		out.push({
			id,
			name: name.slice(0, 64),
			role: typeof role === 'string' ? role.slice(0, 32) : undefined,
			model: typeof model === 'string' ? model.slice(0, 64) : undefined,
			tier: normalizeTier(typeof tier === 'string' ? tier : undefined),
			downgraded: downgraded === true ? true : undefined,
		});
	}
	return out;
}

/**
 * The ONE rule for a dollar figure arriving on the wire — used by both the
 * per-child spend and the batch's up-front reservation.
 *
 * `undefined` means "no figure to show", and 0 counts as that: a model with no
 * pricing entry reports 0, and "$0.0000" reads as "this was free" rather than
 * "we don't know". A NaN or a stringified amount is a malformed frame; letting
 * either through puts NaN in a total that is then rendered.
 *
 * No REDUCER may re-check the result. An identical guard inside the reducers
 * masks every mutation of this one, which is exactly how the first version of
 * this passed its own malformed-input test with the check deleted. A template
 * asking "is there a number to render here?" is a different question and is
 * free to ask it.
 */
function reportableUsd(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** Register a batch and its children. Idempotent on replay of the same `spawnId`. */
function startSpawn(
	state: AttributionState,
	spawnId: string,
	children: AnnouncedSubAgent[],
	startedAt: number,
	estimatedCostUSD?: number | undefined,
): void {
	if (!spawnId || children.length === 0) return;
	state.spawns = state.spawns ?? {};
	state.subAgents = state.subAgents ?? {};
	if (state.spawns[spawnId]) return;
	state.spawns[spawnId] = {
		spawnId,
		childIds: children.map((c) => c.id),
		elapsedS: 0,
		startedAt,
		...(estimatedCostUSD !== undefined ? { estimatedCostUSD } : {}),
	};
	for (const c of children) {
		state.subAgents[c.id] = {
			id: c.id,
			name: c.name,
			role: c.role,
			model: c.model,
			tier: c.tier,
			downgraded: c.downgraded,
			status: 'running',
			toolCalls: [],
		};
	}
}

/**
 * The child an event is attributed to, or `null` for the main agent.
 *
 * A `subAgentId` the client has never seen returns `null` for the CHILD but the
 * caller must still not fall back to the main agent — see `isChildEvent`. That
 * split matters: silently crediting an unknown child's work to the main agent is
 * the exact defect this module exists to remove, so an unattributable event is
 * dropped instead.
 */
function childFor(state: AttributionState, subAgentId: unknown): SubAgentActivity | null {
	if (typeof subAgentId !== 'string' || subAgentId.length === 0) return null;
	return state.subAgents?.[subAgentId] ?? null;
}

/** True when the engine attributed this event to a child, known to us or not. */
export function isChildEvent(subAgentId: unknown, subAgent: unknown): boolean {
	return (typeof subAgentId === 'string' && subAgentId.length > 0)
		|| (typeof subAgent === 'string' && subAgent.length > 0);
}

/**
 * Find the call a `tool_result` closes, within ONE agent's own call list.
 *
 * Matching by name is only sound because the lists are per-agent now. It used to
 * run over a single shared list, so a child's `read_file` result closed the
 * PARENT's still-running `read_file` — two agents doing the same thing at the
 * same time is the normal case for a delegation, not an edge case.
 */
function matchToolResult(calls: ToolCallInfo[], name: string): ToolCallInfo | undefined {
	return calls.find((t) => t.name === name && t.status === 'running')
		?? calls.findLast((t) => t.name === name);
}

/**
 * File a `tool_call` on the message, attributed to whoever made it.
 *
 * Owns BOTH outcomes on purpose. A child's call goes on the child's card and
 * never touches `msg.toolCalls`; the parent's keeps the existing dedup and the
 * interleaved block. An event attributed to a child we have no record of (a
 * lost `spawn` frame) is dropped — invisible beats crediting a sub-agent's work
 * to the main agent, which is the defect this whole module removes.
 *
 * `onTextBlockCompleted` fires when pushing this call finalises a preceding
 * text block, so the caller can start auto-speak without waiting for turn_end.
 */
export function recordToolCall(
	state: AttributionState,
	ev: ToolEventData,
	onTextBlockCompleted?: (text: string, blockIndex: number) => void,
): Attribution {
	const name = String(ev.name ?? '');
	// Dedup: a re-delivered frame must not append a second row, because
	// `matchToolResult` closes the FIRST match and the duplicate would sit at
	// "running" forever. Applied to both sides — the child's events ride the same
	// stream and the same re-attach replay as the parent's.
	const isDuplicate = (calls: readonly ToolCallInfo[]): boolean => {
		const last = calls[calls.length - 1];
		return !!last && last.name === name && last.status === 'running'
			&& JSON.stringify(last.input) === JSON.stringify(ev.input);
	};
	if (isChildEvent(ev.subAgentId, ev.subAgent)) {
		const child = childFor(state, ev.subAgentId);
		if (!child) return 'dropped';
		if (!isDuplicate(child.toolCalls)) {
			child.toolCalls.push({ name, input: ev.input, status: 'running' });
		}
		return 'child';
	}
	state.toolCalls = state.toolCalls ?? [];
	if (isDuplicate(state.toolCalls)) return 'parent';
	const index = state.toolCalls.length;
	state.toolCalls.push({ name, input: ev.input, status: 'running' });
	state.blocks = state.blocks ?? [];
	const prev = state.blocks[state.blocks.length - 1];
	if (prev && prev.type === 'text') onTextBlockCompleted?.(prev.text, state.blocks.length - 1);
	state.blocks.push({ type: 'tool_call', index });
	return 'parent';
}

/**
 * File a `tool_result` against the call it closes, in ITS agent's own list.
 *
 * Returns the closed call so the caller can drive the Context panel — but only
 * for the main agent's calls; a child's tool must not hijack the sidebar away
 * from what the user is actually following.
 */
export function recordToolResult(
	state: AttributionState,
	ev: ToolEventData,
): { scope: Attribution; call: ToolCallInfo | null } {
	const name = String(ev.name ?? '');
	const close = (call: ToolCallInfo | undefined): ToolCallInfo | null => {
		if (!call) return null;
		call.result = String(ev.result ?? '');
		call.status = ev.isError === true ? 'error' : 'done';
		if (call.status === 'done' && ev.softFailure === true) call.unsuccessful = true;
		const reason = containedReason(ev.contained);
		if (reason !== undefined) call.contained = reason;
		if (ev.wayOut === false) call.wayOut = false;
		return call;
	};
	if (isChildEvent(ev.subAgentId, ev.subAgent)) {
		const child = childFor(state, ev.subAgentId);
		if (!child) return { scope: 'dropped', call: null };
		close(matchToolResult(child.toolCalls, name));
		return { scope: 'child', call: null };
	}
	return { scope: 'parent', call: close(matchToolResult(state.toolCalls ?? [], name)) };
}

/**
 * Apply a `spawn` event: register the batch, its children, and the block that
 * places the panel where the delegation happened. Returns false for a payload
 * the UI cannot render (no id, no children) so the caller can skip its own
 * side effects too.
 */
export function recordSpawn(state: AttributionState, data: Record<string, unknown>, now: number): boolean {
	const spawnId = typeof data['spawnId'] === 'string' ? data['spawnId'] : '';
	const children = parseAnnouncedSubAgents(data['subAgents']);
	if (!spawnId || children.length === 0) return false;
	if (state.spawns?.[spawnId]) return true; // replayed frame — already placed
	startSpawn(state, spawnId, children, now, reportableUsd(data['estimatedCostUSD']));
	state.blocks = state.blocks ?? [];
	state.blocks.push({ type: 'spawn', spawnId });
	return true;
}

/**
 * Apply a `spawn_progress` heartbeat.
 *
 * Takes the raw payload rather than pre-extracted arguments, and so do its
 * siblings. The caller is `chat.svelte.ts`, which this repo's vitest cannot
 * import (no svelte plugin — a `.svelte.ts` module throws on `$state`), so
 * every field name read THERE is a name no test can check: `data['subAgent']`
 * where `data['subAgentId']` was meant type-checks fine, both being `unknown`,
 * and children would simply never settle. Reading the wire here puts those
 * names under test.
 */
export function applySpawnProgress(state: AttributionState, data: Record<string, unknown>): void {
	const spawnId = data['spawnId'];
	const elapsedS = Number(data['elapsedS'] ?? 0);
	const running = Array.isArray(data['running']) ? (data['running'] as string[]) : [];
	if (typeof spawnId !== 'string') return;
	const batch = state.spawns?.[spawnId];
	if (!batch) return;
	batch.elapsedS = elapsedS;
	// The heartbeat is the resync path for a dropped `spawn_child_done`: anything
	// the engine no longer lists as running has finished, whether or not we saw
	// its completion event. Outcome is unknown, so only 'running' is cleared.
	const stillRunning = new Set(running);
	for (const id of batch.childIds) {
		const child = state.subAgents?.[id];
		if (child && child.status === 'running' && !stillRunning.has(id)) child.status = 'done';
	}
}

/** Apply a `spawn_child_done`. Reads the wire itself — see `applySpawnProgress`. */
export function applyChildDone(state: AttributionState, data: Record<string, unknown>): void {
	const child = childFor(state, data['subAgentId']);
	if (!child) return;
	child.status = data['ok'] !== true ? 'error' : data['refused'] === true ? 'refused' : 'done';
	child.elapsedS = Number(data['elapsedS'] ?? 0);
	const costUsd = reportableUsd(data['costUsd']);
	if (costUsd !== undefined) child.costUsd = costUsd;
}

/**
 * What a batch cost, and how long it took.
 *
 * Elapsed comes from the children once they are all finished: the heartbeat
 * stops at its last 5s tick, so a batch whose children ran 17s would otherwise
 * be reported as "12s" next to a child row reading "17s". While work is still
 * running the caller's wall-clock is the better number.
 */
export function batchTotals(state: AttributionState, spawnId: string): {
	children: SubAgentActivity[];
	running: SubAgentActivity[];
	/** Children whose every tool call was refused because the chat read data through a store connection. */
	refused: SubAgentActivity[];
	/** What the batch has actually spent so far. Never an estimate. */
	costUsd: number;
	/**
	 * The engine's up-front CEILING for the batch, or null when it should not be
	 * shown — because spend is known, or nothing is running any more.
	 */
	estimateMaxUsd: number | null;
	settledElapsedS: number | null;
} {
	const batch = state.spawns?.[spawnId];
	const children = (batch?.childIds ?? [])
		.map((id) => state.subAgents?.[id])
		.filter((c): c is SubAgentActivity => !!c);
	const running = children.filter((c) => c.status === 'running');
	const refused = children.filter((c) => c.status === 'refused');
	const spent = children.reduce((sum, c) => sum + (c.costUsd ?? 0), 0);
	// Two different numbers, never merged into one. The engine's figure is a
	// CEILING — `estimateSpawnCost` prices maxIterations × a full output fill —
	// so presenting it as "roughly what this cost" overstates a finished batch,
	// often by a lot. The CLI has always labelled it "est. max"; so does the panel.
	//
	// It is shown only while something is still RUNNING. Without that condition a
	// batch whose children all report zero cost (a model with no pricing entry —
	// the case `reportableUsd` exists for) would keep displaying the ceiling next
	// to "done", forever, as if that were the bill.
	//
	// Deliberately NOT re-validated here — `reportableUsd` already decided, and a
	// second `> 0` at this line would make every mutation of that one invisible.
	const estimate = batch?.estimatedCostUSD;
	return {
		children,
		running,
		refused,
		costUsd: spent,
		estimateMaxUsd: spent === 0 && running.length > 0 && estimate !== undefined ? estimate : null,
		settledElapsedS: running.length > 0 || children.length === 0
			? null
			: Math.max(...children.map((c) => c.elapsedS ?? 0)),
	};
}

// ── Tool-row folding ────────────────────────────────────────────────────────

/**
 * `error` beats `running` beats `done`, so a folded row shows the worst state of
 * its members. Ranked rather than branched so the reducer is symmetric ("which of
 * these two is worse?") instead of a chain of escalation-only ifs.
 */
const TOOL_STATUS_RANK: Record<ToolCallInfo['status'], number> = { done: 0, running: 1, error: 2 };

export function worstStatus(a: ToolCallInfo['status'], b: ToolCallInfo['status']): ToolCallInfo['status'] {
	return TOOL_STATUS_RANK[a] >= TOOL_STATUS_RANK[b] ? a : b;
}

/** How a call ended, as its line shows it; see {@link ToolOutcome}. */
export function toolOutcome(tc: ToolCallInfo): ToolOutcome {
	if (tc.status === 'error') return 'error';
	return tc.unsuccessful === true ? 'unsuccessful' : 'ok';
}

/**
 * Whether a call joins the row before it: the same action, the same outcome, and a subject on
 * both or on neither. A failed call never folds with one that worked: folded, the worst status
 * won, and a finished write under an earlier failed one read as failed. A call without a subject
 * never folds into a row with subjects (nor the other way): it would leave no trace there.
 * Running and done share the outcome `ok`, so a row still running stays one row while it runs.
 *
 * The ONE rule both folds use: the sub-agent panel's ({@link foldToolRows}) and the transcript's
 * (`groupedToolCalls` in ChatView).
 */
export function joinsToolRow(
	row: { action: string; subjects: readonly string[]; outcome: ToolOutcome },
	label: { action: string; subject: string },
	outcome: ToolOutcome,
): boolean {
	return row.action === label.action
		&& row.outcome === outcome
		&& (row.subjects.length === 0) === (label.subject === '');
}

/** One rendered row: consecutive calls of the same action and outcome, their subjects merged. */
export interface ToolRow {
	action: string;
	subjects: string[];
	status: ToolCallInfo['status'];
	outcome: ToolOutcome;
	/** The action reads its failed form (a participle has one, a noun or raw name does not): the row
	 *  says by itself that the call did not succeed. Calls of one row share action and outcome, so
	 *  the first call's label holds for all. */
	failedWord: boolean;
}

/**
 * Fold a flat run of tool calls into rows — consecutive calls that {@link joinsToolRow}
 * become one row with deduped subjects.
 *
 * WHY THIS IS HERE AND NOT IN THE COMPONENT. The parent transcript has folded its
 * tool calls since long before sub-agents existed: forty `read_file` calls render
 * as one "Datei gelesen: a, b, c…" row. When child activity moved out of
 * `msg.toolCalls` and into its own panel, it lost that — the panel emitted one
 * `<li>` per call, so a `researcher` child that reads forty files turned a
 * delegation into the longest thing in the transcript. Same data, same intent —
 * but NOT literally the transcript's fold: `groupedToolCalls` in ChatView keeps
 * its own loop, because it also interleaves `plan_task` / `artifact_save` blocks
 * and emits a richer row. The two share `joinsToolRow` and `worstStatus`. What
 * this placement buys is that the PANEL's fold sits in a tested module instead
 * of a template, where a deleted branch is invisible to CI.
 *
 * `labelOf` is injected because label resolution needs the i18n `t` the component
 * owns. A call the labeller hides (returns null) is dropped from the rows, which
 * is the parent's behaviour too — a hidden call must not break a fold across it,
 * so the neighbours on either side still merge.
 */
export function foldToolRows(
	calls: readonly ToolCallInfo[],
	labelOf: (tc: ToolCallInfo) => { action: string; subject: string; failed?: true } | null,
): ToolRow[] {
	const rows: ToolRow[] = [];
	for (const tc of calls) {
		const label = labelOf(tc);
		if (!label) continue;
		const outcome = toolOutcome(tc);
		const last = rows[rows.length - 1];
		if (last && joinsToolRow(last, label, outcome)) {
			if (label.subject && !last.subjects.includes(label.subject)) last.subjects.push(label.subject);
			last.status = worstStatus(last.status, tc.status);
		} else {
			rows.push({ action: label.action, subjects: label.subject ? [label.subject] : [], status: tc.status, outcome, failedWord: label.failed === true });
		}
	}
	return rows;
}
