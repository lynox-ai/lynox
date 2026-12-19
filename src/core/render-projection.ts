import type { ThreadMessageRecord } from './thread-store.js';

/**
 * Placeholder substituted by the agent for a thinking-only turn — a turn whose
 * entire output budget went to extended thinking, leaving no text. The agent
 * persists this so the message JSON stays valid for Anthropic (an empty
 * assistant content array is rejected), but it is a persistence artifact, NOT
 * something the user should see — `projectMessages` suppresses it
 * (2026-06-05: a "[…]" bubble at the end of a long chat). Shared so the agent's
 * substitution and this filter can never drift apart.
 */
export const THINKING_ONLY_PLACEHOLDER = '[…]';

/**
 * Trailing text block the agent appends to a tool-result carrier turn so the
 * model unmistakably reads it as the output of ITS OWN tool calls — not a new
 * (empty) user message. Without it, models sometimes reply "looks like an empty
 * submit / let me know when you want to continue" (a wasted, billed turn — prod
 * thread 2026-06-11). Lives at the decision point (the tool-result turn) rather
 * than the always-on system prefix, so it costs ~nothing per non-tool turn.
 * Shared so the agent's append and this projection's carrier-detection +
 * suppression can never drift apart — the hint must never render as a bubble.
 */
export const TOOL_RESULT_CONTINUATION_HINT =
  '[The block(s) above are results of your own tool calls — continue the task or briefly confirm. This is not a new user message.]';

/**
 * Text block the agent adds to a terminal tool's result carrier when no reply text came after the
 * turn's last step: the model put tool steps (and perhaps remarks between them) and chips out, but
 * no answer. The agent asks once for the reply (see the `endsTurn` branch in agent.ts). The answer
 * may also stand in the response that called the last tools; the request says not to repeat it
 * then, but to close with one short sentence, and says that notes on what was still being checked
 * are not an answer. Like the
 * continuation hint it is model-only and must never render as a bubble; shared so the append and
 * the suppression cannot drift apart.
 */
export const MISSING_REPLY_PROMPT =
  '[Your turn ended with the follow-up suggestions, and no text came after your last step. If your answer to the user is not written yet, write it now, as text. Notes on what you were still checking are not an answer. If the answer already stands above, do not repeat it: write one short closing sentence instead. The suggestions are already shown: do not call suggest_follow_ups again.]';

/**
 * The earlier wording of {@link MISSING_REPLY_PROMPT}. Stored threads still carry it, so it stays
 * hidden from rendering the same way; the agent no longer sends it.
 */
export const LEGACY_MISSING_REPLY_PROMPT =
  '[Your turn ended with the follow-up suggestions but without any reply text, so the user sees no answer. Write your reply to the user now, as text. The suggestions are already shown: do not call suggest_follow_ups again.]';

/**
 * Prefix for the model-only extended-tool-guidance carrier block (see
 * `ToolEntry.detailedGuidance`). The agent injects `${TOOL_GUIDANCE_MARKER} <tool>:
 * <guidance>` into the tool-result carrier the first time a tool with detailed
 * guidance is used; like the continuation hint it must NEVER render as a chat
 * bubble. A prefix (not an exact string) because the guidance text varies per
 * tool. Shared so the agent's append and this projection's suppression can never
 * drift apart.
 */
export const TOOL_GUIDANCE_MARKER = '[tool-guidance]';

/**
 * User turn the agent injects when a response stops at `max_tokens` and it asks
 * the model to continue. It is persisted with the thread (the model must see it
 * on resume), but the user never wrote it — `projectMessages` suppresses it
 * (stored threads held such rows, each rendered as an English user bubble
 * after a reload). Matched by exact content, so rows stored
 * before this constant existed are suppressed too: if the wording ever changes,
 * keep today's string as a legacy match, or those rows come back.
 */
export const MAX_TOKENS_CONTINUATION_PROMPT =
  'Your previous response was truncated due to length. Please continue from where you left off.';

/**
 * The continuation after a truncated turn that held only thinking. Its thinking is not kept in
 * the history (the agent strips thinking blocks), so "continue from where you left off" points
 * at nothing the model can see: it starts the same reasoning over, and the next turn is cut off
 * the same way. This one says what happened and asks for an act. Persisted and suppressed in
 * the projection like {@link MAX_TOKENS_CONTINUATION_PROMPT}; keep today's string as a legacy
 * match if the wording ever changes.
 */
export const THINKING_ONLY_CONTINUATION_PROMPT =
  'Your previous turn spent its whole output limit on thinking and produced no answer and no tool call. That thinking is not kept, so do not start it over. Act now: call a tool, or answer with what you have.';

/**
 * The user turn a thread the engine starts opens with, in each language the notices speak: a
 * scheduled run's question (`workflow-questions.ts`) and a report on a run or a watch
 * (`escalation.ts`). A resumable conversation starts with a user turn, so the engine writes one;
 * the owner never wrote it, and the first line below it already says where it comes from, so
 * `projectMessages` suppresses it in the chat's view (the debug export's raw view keeps it).
 * Matched by exact content: if the wording ever changes, keep today's strings as a legacy match,
 * or stored threads show it again in the owner's bubble.
 */
export const RUN_QUESTION_OPENER = {
  en: 'My scheduled workflow has a question.',
  de: 'Mein geplanter Workflow hat eine Frage.',
} as const;
export const RUN_REPORT_OPENER = {
  en: 'What happened with my automation?',
  de: 'Was ist mit meiner Automation passiert?',
} as const;

/** The engine's openers that never render in the chat. */
const ENGINE_OPENERS: ReadonlySet<string> = new Set<string>([...Object.values(RUN_QUESTION_OPENER), ...Object.values(RUN_REPORT_OPENER)]);

/**
 * UI-ready projection of stored thread messages.
 *
 * The storage layer keeps raw Anthropic `BetaMessageParam` shape (role + content
 * blocks). The Web UI wants a flattened, role-aware shape with tool-calls and
 * their results paired into a single structure, safety wrappers stripped, and
 * tool-result carrier messages (role='user' with tool_result blocks) merged
 * into the preceding assistant turn rather than rendered as empty user bubbles.
 *
 * `projectMessages()` is the single entry point; the shapes below mirror the
 * Web UI `ChatMessage` / `ContentBlock` / `ToolCallInfo` interfaces so the
 * client can consume them 1:1 without reverse-engineering.
 */

export interface RenderedToolCall {
  name: string;
  input: unknown;
  result?: string;
  status: 'running' | 'done' | 'error';
  /** The call returned, but the tool recorded it as not done (a soft failure: a refusal, a
   *  failed check, a non-zero exit). Set only on a `done` call; absent otherwise. */
  unsuccessful?: true;
}

export type RenderedContentBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_call'; index: number };

/** Token/cost rollup for one assistant turn. Mirrors the Web UI `UsageInfo`
 *  so the client consumes it 1:1. `tokensIn` is the full input (base + both
 *  cache buckets). */
export interface RenderedUsage {
  tokensIn: number;
  tokensOut: number;
  cacheRead: number;
  cacheWrite: number;
  costUsd: number;
  model?: string;
  /** Sub-agent spend for this turn (see `RunUsageSummary.spawnCostUsd`). Carried
   *  through the projection so a reloaded thread shows the same total as the
   *  live one — the footer adds it to `costUsd`. */
  spawnCostUsd?: number;
  /** Diagnostics fields persisted in usage_json (see RunUsageSummary) so the
   *  opt-in diagnostics panel survives a thread resume. */
  runId?: string;
  durationMs?: number;
  /** The run's requests to APIs with a cost (see `RunUsageSummary.apiCalls`), so a reloaded
   *  thread shows the same count and cost as the live one. */
  apiCalls?: number;
  apiCostUsd?: number;
  apiCostEstimated?: boolean;
  apiCallsUnpriced?: number;
}

/** Structured failure-note marker (B-full). The engine persists this as the
 *  content of a display-only assistant row instead of an English prose note,
 *  so the UI can render a localized message keyed by `code`. `detail` is a
 *  sanitized provider-error snippet (may be empty/absent). */
export interface DisplayNoteMarker {
  code: string;
  detail?: string;
  /** Written by the engine for a stop whose completed prefix stayed in the
   *  model's context (run-stop.ts). Not rendered. */
  inContext?: true;
  /** The approval entry a note about a mail the owner approved speaks of, and the outcome code
   *  the approvals page shows for it (`approval-view.ts`), so the chat can name the reason and
   *  lead to the entry. */
  approval?: { id: string; outcome: string };
  /** For a run the instance's own spending cap blocked: which cap, and the amounts the chat names
   *  ("the daily limit of $5 is reached, today $5.12"). The page words the sentence; the engine's
   *  English reason stays the note's `detail`. */
  budget?: BudgetNoteRef;
}

/** Which cap a blocked run reached, with its limit and the spend held against it, in USD. */
export interface BudgetNoteRef {
  cap: 'daily' | 'monthly' | 'unknown';
  limitUSD?: number;
  spentUSD?: number;
  /** The cap that stopped the run is the owner's own value, below the ceiling the environment
   *  sets: the chat names it as the owner's own and where to change it. */
  own?: boolean;
}

export interface RenderedMessage {
  seq: number;
  role: 'user' | 'assistant';
  content: string;
  blocks?: RenderedContentBlock[];
  toolCalls?: RenderedToolCall[];
  usage?: RenderedUsage;
  /** Set when this row is a B-full failure note — the client renders a
   *  localized banner from `note.code` instead of `content`. */
  note?: DisplayNoteMarker;
  /** On a user row: the key the chat client gave this message (`ChatRunIdempotency`), when it
   *  sent one. The client recognises its own message by it after a reload. */
  client_key?: string;
  created_at: string;
}

const NOTE_KEY = '_lynox_note';

/** Build the content payload for a display-only failure note. Persisted via
 *  `ThreadStore.appendDisplayNotes`; recognized on read by `parseDisplayNote`. */
export function buildDisplayNoteContent(code: string, detail?: string, inContext?: boolean): Record<string, DisplayNoteMarker> {
  const marker: DisplayNoteMarker = detail !== undefined && detail !== '' ? { code, detail } : { code };
  if (inContext === true) marker.inContext = true;
  return { [NOTE_KEY]: marker };
}

/** The content of a note about an approved mail: its code, and the entry and outcome it speaks of. */
export function buildApprovalNoteContent(code: string, approval: { id: string; outcome: string }): Record<string, DisplayNoteMarker> {
  return { [NOTE_KEY]: { code, approval: { id: approval.id, outcome: approval.outcome } } };
}

/** An entry id and an outcome code as the engine writes them; anything else on read is dropped. */
const APPROVAL_ID_RE = /^[A-Za-z0-9-]{1,64}$/;
const APPROVAL_OUTCOME_RE = /^[a-z_]{1,40}$/;

/** A budget reference as the engine writes it; anything else on read is dropped, field by field. */
export function parseBudgetRef(v: unknown): BudgetNoteRef | null {
  if (typeof v !== 'object' || v === null) return null;
  const r = v as Record<string, unknown>;
  const cap = r['cap'];
  if (cap !== 'daily' && cap !== 'monthly' && cap !== 'unknown') return null;
  const ref: BudgetNoteRef = { cap };
  const amount = (x: unknown): number | undefined => typeof x === 'number' && Number.isFinite(x) && x >= 0 ? x : undefined;
  const limitUSD = amount(r['limitUSD']);
  const spentUSD = amount(r['spentUSD']);
  if (limitUSD !== undefined) ref.limitUSD = limitUSD;
  if (spentUSD !== undefined) ref.spentUSD = spentUSD;
  if (r['own'] === true) ref.own = true;
  return ref;
}

function parseApprovalRef(v: unknown): { id: string; outcome: string } | null {
  if (typeof v !== 'object' || v === null) return null;
  const id = (v as Record<string, unknown>)['id'];
  const outcome = (v as Record<string, unknown>)['outcome'];
  return typeof id === 'string' && APPROVAL_ID_RE.test(id) && typeof outcome === 'string' && APPROVAL_OUTCOME_RE.test(outcome)
    ? { id, outcome } : null;
}

/** Strip control chars + cap length for a failure-note detail embedded from a
 *  provider error body, which can echo attacker-influenced bytes (e.g. a
 *  fetched URL reflected in a 4xx). Done char-by-char to avoid a control-char
 *  regex literal. */
export function sanitizeNoteDetail(s: string): string {
  let out = '';
  for (const ch of s) {
    const c = ch.codePointAt(0) ?? 0;
    out += c < 0x20 || c === 0x7f ? ' ' : ch;
  }
  return out.slice(0, 300);
}

function parseDisplayNote(raw: string): DisplayNoteMarker | null {
  try {
    const v = JSON.parse(raw) as unknown;
    if (v && typeof v === 'object' && !Array.isArray(v) && NOTE_KEY in v) {
      const m = (v as Record<string, unknown>)[NOTE_KEY];
      if (m && typeof m === 'object') {
        const code = (m as Record<string, unknown>)['code'];
        const detail = (m as Record<string, unknown>)['detail'];
        if (typeof code === 'string') {
          const note: DisplayNoteMarker = typeof detail === 'string' ? { code, detail } : { code };
          const approval = parseApprovalRef((m as Record<string, unknown>)['approval']);
          if (approval !== null) note.approval = approval;
          const budget = parseBudgetRef((m as Record<string, unknown>)['budget']);
          if (budget !== null) note.budget = budget;
          return note;
        }
      }
    }
  } catch { /* not JSON / not a note */ }
  return null;
}

interface RawContentBlock {
  type: string;
  text?: string;
  name?: string;
  input?: unknown;
  id?: string;
  tool_use_id?: string;
  content?: unknown;
  is_error?: boolean;
}

// Matches scanToolResult()'s prefix in output-guard.ts.
const TOOL_RESULT_WARNING_RE =
  /^⚠ WARNING: This tool result contains text that resembles prompt injection[^\n]*\.\n\n/;

// Matches wrapUntrustedData()'s envelope in data-boundary.ts.
const UNTRUSTED_DATA_RE =
  /<untrusted_data source="[^"]*">\n?([\s\S]*?)\n?<\/untrusted_data>/g;

// Matches the inner WARNING line wrapUntrustedData emits when injection
// is detected — it appears inside the unwrapped payload after the
// envelope is stripped above.
const INNER_WARNING_RE =
  /^⚠ WARNING: This content contains text that resembles prompt injection[^\n]*\.\n/;

// One attached file as the chat route stores it in the user's message (http-api.ts,
// `wrapUntrustedData(…, 'file_upload')`): the envelope, the warning line when the scan flagged
// the content, then `[File: <name>]` or `[Image: <name>]` and whatever the route put after it.
// Read with fixed checks on the ends and a bounded head, not a pattern over the whole block, so
// the cost does not grow with the block, which can be the user's own text of any length.
const UPLOAD_OPENER = '<untrusted_data source="file_upload">\n';
const UPLOAD_CLOSER = '\n</untrusted_data>';
const UPLOAD_WARNING = '⚠ WARNING: This content contains text that resembles prompt injection';
// sanitizeUploadFilename keeps at most 256 UTF-16 units (`slice(0, 256)`). wrapUntrustedData then
// escapes the opener of each boundary tag in the name, and nothing else. The largest growth per
// opener is the one-unit `<` to `&lt;`, four times; an entity opener is at least four units long
// and grows by four. So a stored name is at most the cap times four.
const UPLOAD_NAME_SANITIZER_CAP = 256;
const UPLOAD_ESCAPE_MAX_GROWTH = 4;
const UPLOAD_NAME_MAX_UNITS = UPLOAD_NAME_SANITIZER_CAP * UPLOAD_ESCAPE_MAX_GROWTH;
// Room for the warning line, `[Image: ` and the longest name; the cost stays bounded by this.
const UPLOAD_HEAD_CHARS = 2048;

/** The file's name when `text` is one attached-file block, else null. */
function uploadNameOf(text: string): string | null {
  if (!text.startsWith(UPLOAD_OPENER) || !text.endsWith(UPLOAD_CLOSER)) return null;
  const bodyEnd = text.length - UPLOAD_CLOSER.length;
  if (bodyEnd < UPLOAD_OPENER.length) return null;
  let head = text.slice(UPLOAD_OPENER.length, Math.min(bodyEnd, UPLOAD_OPENER.length + UPLOAD_HEAD_CHARS));
  if (head.startsWith(UPLOAD_WARNING)) {
    const lineEnd = head.indexOf('\n');
    if (lineEnd < 0) return null;
    head = head.slice(lineEnd + 1);
  }
  const start = head.startsWith('[File: ') ? '[File: '.length : head.startsWith('[Image: ') ? '[Image: '.length : 0;
  if (start === 0) return null;
  // The name ends at the first `]` that the end of the head, a line break or ` — ` follows.
  let close = head.indexOf(']', start);
  while (close >= 0 && close - start <= UPLOAD_NAME_MAX_UNITS) {
    if (close + 1 === head.length || head[close + 1] === '\n' || head.startsWith(' — ', close + 1)) {
      return head.slice(start, close);
    }
    close = head.indexOf(']', close + 1);
  }
  return null;
}

/**
 * Strip server-injected safety wrappers from tool-result text. The wrappers
 * are defense-in-depth for the model's context; they should not bleed into
 * the user-facing render path. Storage keeps the originals intact.
 */
export function stripSafetyMarkers(s: string): string {
  if (!s) return s;
  let out = s.replace(TOOL_RESULT_WARNING_RE, '');
  out = out.replace(UNTRUSTED_DATA_RE, '$1');
  out = out.replace(INNER_WARNING_RE, '');
  return out;
}

function toolResultContentToString(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((b) => {
      const block = b as RawContentBlock;
      if (block.type === 'text') return block.text ?? '';
      if (block.type === 'image') return '[image]';
      return '';
    })
    .join('');
}

function extractTextFromBlocks(blocks: RawContentBlock[]): string {
  return blocks
    .filter((b) => b.type === 'text')
    .map((b) => b.text ?? '')
    .join('');
}

function parseContent(raw: string): RawContentBlock[] | string {
  try {
    const v = JSON.parse(raw) as unknown;
    if (typeof v === 'string') return v;
    if (Array.isArray(v)) return v as RawContentBlock[];
    return '';
  } catch {
    return raw;
  }
}

/** Parse the stored `usage_json` column into a `RenderedUsage`. Tolerant:
 *  null / malformed / missing-fields all collapse to `undefined`, so a bad
 *  row degrades to "no footer" instead of breaking the whole projection. */
function parseUsage(raw: string | null): RenderedUsage | undefined {
  if (!raw) return undefined;
  try {
    const v = JSON.parse(raw) as unknown;
    if (v === null || typeof v !== 'object') return undefined;
    const u = v as Record<string, unknown>;
    if (typeof u['tokensIn'] !== 'number') return undefined;
    const num = (k: string): number => (typeof u[k] === 'number' ? (u[k] as number) : 0);
    const usage: RenderedUsage = {
      tokensIn: u['tokensIn'],
      tokensOut: num('tokensOut'),
      cacheRead: num('cacheRead'),
      cacheWrite: num('cacheWrite'),
      costUsd: num('costUsd'),
    };
    if (typeof u['model'] === 'string') usage.model = u['model'].slice(0, 64);
    if (typeof u['runId'] === 'string') usage.runId = u['runId'].slice(0, 64);
    if (typeof u['durationMs'] === 'number') usage.durationMs = u['durationMs'];
    // Only carried when positive: the writer omits the key for a turn that
    // delegated nothing, and a stored 0 would add a pointless "+$0.00" split to
    // the footer tooltip.
    if (typeof u['spawnCostUsd'] === 'number' && u['spawnCostUsd'] > 0) {
      usage.spawnCostUsd = u['spawnCostUsd'];
    }
    // Only with a positive whole count: the writer omits the keys for a run that sent none.
    const calls = u['apiCalls'];
    if (typeof calls === 'number' && Number.isInteger(calls) && calls > 0) {
      usage.apiCalls = calls;
      const usd = u['apiCostUsd'];
      usage.apiCostUsd = typeof usd === 'number' && Number.isFinite(usd) && usd >= 0 ? usd : 0;
      usage.apiCostEstimated = u['apiCostEstimated'] === true;
      const unpriced = u['apiCallsUnpriced'];
      usage.apiCallsUnpriced = typeof unpriced === 'number' && Number.isInteger(unpriced) && unpriced > 0 ? Math.min(unpriced, calls) : 0;
    }
    return usage;
  } catch {
    return undefined;
  }
}

/** The interleaved-block view of an assistant message: its own `blocks` when it
 *  has them, else a single synthesized text block from `content` (so a
 *  string-content iteration still contributes to a merged block sequence). */
function asBlocks(m: RenderedMessage): RenderedContentBlock[] {
  if (m.blocks && m.blocks.length > 0) return m.blocks;
  if (m.content) return [{ type: 'text', text: m.content }];
  return [];
}

/**
 * Merge one assistant iteration (`add`) into the running turn message (`into`).
 * A multi-step turn is persisted as several assistant rows (text → tool_use →
 * [tool_result carrier] → text → …); the carriers are already suppressed by the
 * main loop, so consecutive assistant entries in the projection are iterations
 * of ONE turn and must render as ONE bubble — matching the live stream, which
 * accumulates them into a single message (chat.svelte.ts). Without this a
 * resumed turn shows as N "assistant"-badged blocks with N footers (#4).
 *
 * - `blocks` are concatenated with `add`'s tool_call indices shifted past
 *   `into`'s existing tool calls, and a text/text seam coalesced into one block
 *   (same growing-text-block behaviour as the live path).
 * - `content` gets the live `\n\n` separator when text follows a tool call.
 * - `usage` takes `add`'s when present — only the FINAL row of a run carries the
 *   cumulative rollup (ThreadStore.setMessageUsage), so last-non-null = the
 *   turn's Σ total the live footer shows.
 */
function mergeAssistantInto(into: RenderedMessage, add: RenderedMessage): void {
  const intoToolCount = into.toolCalls?.length ?? 0;
  const intoBlocks = asBlocks(into);
  const addBlocks = asBlocks(add).map((b) =>
    b.type === 'tool_call' ? { type: 'tool_call' as const, index: b.index + intoToolCount } : b);

  const mergedBlocks: RenderedContentBlock[] = intoBlocks.slice();
  for (const b of addBlocks) {
    const last = mergedBlocks[mergedBlocks.length - 1];
    if (b.type === 'text' && last && last.type === 'text') {
      mergedBlocks[mergedBlocks.length - 1] = { type: 'text', text: last.text + b.text };
    } else {
      mergedBlocks.push(b);
    }
  }

  if (into.content && add.content) {
    const lastIntoBlock = intoBlocks[intoBlocks.length - 1];
    if (lastIntoBlock && lastIntoBlock.type === 'tool_call'
      && !into.content.endsWith('\n') && !into.content.endsWith(' ')) {
      into.content += '\n\n';
    }
  }
  into.content += add.content;
  if (mergedBlocks.length > 0) into.blocks = mergedBlocks;
  if (add.toolCalls && add.toolCalls.length > 0) {
    into.toolCalls = [...(into.toolCalls ?? []), ...add.toolCalls];
  }
  if (add.usage) into.usage = add.usage;
}

/**
 * @param opts.mergeTurns — collapse a turn's consecutive assistant iterations
 *   into one message (the UI-ready default). Pass `false` for a raw,
 *   per-iteration view — the debug export wants the granular row-by-row truth,
 *   not the merged bubble the chat renders (#4). It also keeps the engine's
 *   opener of a thread it starts, which the chat's view leaves out.
 * @param opts.unsuccessfulToolUseIds — tool calls the ledger records as failed. The stored
 *   tool_result of a soft failure carries no `is_error` (the model must read it as a plain
 *   answer), so the ledger is the only place that knows; a `done` call in this set is marked
 *   `unsuccessful`. A call stored with `is_error` stays `error`.
 */
export function projectMessages(
  records: ThreadMessageRecord[],
  opts?: { mergeTurns?: boolean; unsuccessfulToolUseIds?: ReadonlySet<string> | undefined },
): RenderedMessage[] {
  const mergeTurns = opts?.mergeTurns ?? true;
  const out: RenderedMessage[] = [];
  // Carries tool_use id → its RenderedToolCall, so later tool_result
  // carriers (possibly many messages later) can attach results by id.
  const toolCallById = new Map<string, RenderedToolCall>();
  // Where a suppressed engine opener stood: the answer after it starts a turn of its own, though
  // no user bubble separates it from the one before (two reports in one thread stay two).
  const turnStartsAt = new Set<number>();

  for (const r of records) {
    const content = parseContent(r.content_json);
    const role = r.role === 'assistant' ? 'assistant' : 'user';

    if (role === 'user') {
      if (Array.isArray(content) && content.length > 0
        && content.every((b) => b.type === 'tool_result'
          || (b.type === 'text' && b.text === TOOL_RESULT_CONTINUATION_HINT)
          || (b.type === 'text' && (b.text === MISSING_REPLY_PROMPT || b.text === LEGACY_MISSING_REPLY_PROMPT))
          || (b.type === 'text' && b.text !== undefined && b.text.startsWith(TOOL_GUIDANCE_MARKER)))) {
        // Tool-result carrier (incl. a degenerate hint-only turn): merge any
        // tool_results into previously-emitted tool calls; the hint never
        // renders. Arbitrary user text alongside a tool_result is NOT a carrier
        // (the `every` fails) and renders normally.
        // Never renders as its own bubble.
        for (const block of content) {
          const id = block.tool_use_id ?? '';
          const target = toolCallById.get(id);
          if (!target) continue;
          const text = toolResultContentToString(block.content);
          target.result = stripSafetyMarkers(text);
          target.status = block.is_error ? 'error' : 'done';
          if (target.status === 'done' && opts?.unsuccessfulToolUseIds?.has(id) === true) target.unsuccessful = true;
        }
        continue;
      }

      // In the chat's view an attached file shows as its name, on the line the chat writes when
      // the message is sent (`\n📎 a.csv, b.png`), not as its content: the stored message keeps
      // each file as a block of its own, before the words, for the model. The raw view keeps them.
      const uploads: string[] = [];
      // The route puts the user's own words last (http-api.ts), so the last text block is never
      // read as a file, whatever the user typed.
      const wordsAt = Array.isArray(content) ? content.map((b) => b.type).lastIndexOf('text') : -1;
      const shown = mergeTurns && Array.isArray(content)
        ? content.filter((b, i) => {
            const name = i !== wordsAt && b.type === 'text' && typeof b.text === 'string' ? uploadNameOf(b.text) : null;
            if (name === null) return true;
            uploads.push(name);
            return false;
          })
        : content;
      const text = typeof shown === 'string'
        ? shown
        : Array.isArray(shown)
          ? extractTextFromBlocks(shown)
          : '';
      // The agent's own "please continue" turn: the model reads it, the user
      // never wrote it. The answer before and after it renders as one turn.
      if (text === MAX_TOKENS_CONTINUATION_PROMPT || text === THINKING_ONLY_CONTINUATION_PROMPT) continue;
      // The engine's opener of a thread it starts, in the chat's view only: the raw view
      // (`mergeTurns: false`, the debug export) keeps the row the model reads. A message the owner
      // sent from a chat carries its key, so the same words typed there still render; one sent with
      // no key (an API call without one, a row from before keys) and exactly these words does not,
      // and loses nothing, since the four sentences are fixed and say nothing of their own.
      if (mergeTurns && typeof r.client_key !== 'string' && ENGINE_OPENERS.has(text)) { turnStartsAt.add(out.length); continue; }
      out.push({
        seq: r.seq,
        role: 'user',
        content: uploads.length > 0 ? `${text}\n📎 ${uploads.join(', ')}` : text,
        ...(typeof r.client_key === 'string' ? { client_key: r.client_key } : {}),
        created_at: r.created_at,
      });
      continue;
    }

    // role === 'assistant'
    // B-full failure note: a display-only assistant row whose content is a
    // structured marker. Emit it as `note` (localized client-side) rather than
    // running it through the normal text/block projection. Only a display-only row is read as a
    // note: the engine writes every note that way (`appendDisplayNotes`), and an ordinary
    // answer row is never read as a note, whatever its content looks like.
    const note = r.display_only === 1 ? parseDisplayNote(r.content_json) : null;
    if (note) {
      out.push({ seq: r.seq, role: 'assistant', content: '', note, created_at: r.created_at });
      continue;
    }
    const usage = parseUsage(r.usage_json);
    if (typeof content === 'string') {
      const msg: RenderedMessage = {
        seq: r.seq,
        role: 'assistant',
        content,
        created_at: r.created_at,
      };
      if (usage) msg.usage = usage;
      out.push(msg);
      continue;
    }
    if (!Array.isArray(content)) {
      const fallback: RenderedMessage = { seq: r.seq, role: 'assistant', content: '', created_at: r.created_at };
      if (usage) fallback.usage = usage;
      out.push(fallback);
      continue;
    }

    const blocks: RenderedContentBlock[] = [];
    const toolCalls: RenderedToolCall[] = [];
    let textAccum = '';

    for (const block of content) {
      if (block.type === 'text') {
        const text = block.text ?? '';
        blocks.push({ type: 'text', text });
        textAccum += text;
      } else if (block.type === 'tool_use') {
        const idx = toolCalls.length;
        blocks.push({ type: 'tool_call', index: idx });
        const tc: RenderedToolCall = {
          name: block.name ?? '',
          input: block.input,
          status: 'running',
        };
        toolCalls.push(tc);
        if (block.id) toolCallById.set(block.id, tc);
      }
      // thinking blocks + any unknown types: drop silently for render projection
    }

    // Suppress a thinking-only persistence artifact: an assistant turn with no
    // tool calls whose only text is the placeholder (or empty). It carries no
    // information for the user — rendering it shows a confusing empty "[…]"
    // bubble. Its cost still lives in the thread total. Guard the empty-text
    // case to turns whose raw content is ALL text blocks: a turn that produced
    // an image / document / server-tool / other non-text block projects to
    // empty text here (those block types aren't rendered in this loop) but is a
    // REAL message and must NOT be dropped.
    const allBlocksAreText = content.every((b) => b.type === 'text');
    if (toolCalls.length === 0 && (textAccum === THINKING_ONLY_PLACEHOLDER || (textAccum.trim() === '' && allBlocksAreText))) {
      // The suppressed row is dropped, but if it is the run's FINAL row it carries
      // the cumulative usage rollup (setMessageUsage stamps the highest-seq
      // assistant row). Hoist that onto the turn's last visible assistant message
      // so the merged footer still shows the run's Σ total instead of losing it.
      const prev = out[out.length - 1];
      if (usage && prev !== undefined && prev.role === 'assistant' && prev.note === undefined) {
        prev.usage = usage;
      }
      continue;
    }

    const msg: RenderedMessage = {
      seq: r.seq,
      role: 'assistant',
      content: textAccum,
      created_at: r.created_at,
    };
    if (blocks.length > 0) msg.blocks = blocks;
    if (toolCalls.length > 0) msg.toolCalls = toolCalls;
    if (usage) msg.usage = usage;
    out.push(msg);
  }

  // Merge consecutive assistant iterations of the same turn into one message
  // (#4). The main loop emits one entry per stored assistant ROW, but a
  // multi-step turn is many rows; a real USER message (which pushes an entry)
  // separates turns, while tool-result carriers between iterations were
  // suppressed above — so adjacent assistant entries here belong to ONE turn, unless a suppressed
  // engine opener stood between them (`turnStartsAt`).
  // A B-full failure note (`note`) is a distinct localized element and never
  // merges. The shared RenderedToolCall refs mean a carrier's later result
  // update still reaches the merged message's tool call.
  if (!mergeTurns) return out;
  const merged: RenderedMessage[] = [];
  for (const [i, m] of out.entries()) {
    const last = merged[merged.length - 1];
    if (m.role === 'assistant' && m.note === undefined && !turnStartsAt.has(i)
      && last !== undefined && last.role === 'assistant' && last.note === undefined) {
      mergeAssistantInto(last, m);
    } else {
      merged.push(m);
    }
  }
  return merged;
}
