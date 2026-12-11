import type { ToolEntry, MemoryNamespace, IAgent, MemoryScopeRef } from '../../types/index.js';
import { ALL_NAMESPACES } from '../../types/index.js';
import { publishMemoryStore } from '../../core/observability.js';
import { runOutsideCallSlot } from '../../core/call-connection.js';
import { DATE_PREFIX_RE, stripLinePrefixes, untrustedLineKey, untrustedLineKeys } from '../../core/memory-line-key.js';
import { wrapUntrustedData } from '../../core/data-boundary.js';
import { parseScopeString, formatScopeRef, isMoreSpecific, SCOPE_PARAM_DESCRIPTION } from '../../core/scope-resolver.js';
import { estimateTokens } from '../../core/llm-helper.js';
import { deriveTurnUntrusted, describeTurnUntrusted } from '../../core/untrusted-signals.js';
import { appendUntrustedCauseLog } from '../../core/untrusted-cause-log.js';
import { chatThreadOf, privateThreadRefusal } from './private-thread.js';
import { containedRefusal } from '../../core/containment.js';
import { maskEngineEnvSecrets } from '../../core/secret-store.js';
import { ifChanged, ifNonEmptyList, ifPositive, ifTrue, InstanceWriteUnrecorded, withInstanceWrite, withInstanceWriteAs, type InstanceActor, type InstanceTargetPairs } from '../../core/instance-trail.js';

/** A memory row's target: the namespace when it is one of the fixed ones, and the scope's type
 *  only — a scope's id can be a name (`user:<name>`). */
function memoryTarget(namespace: unknown, ...scopes: Array<readonly [string, MemoryScopeRef | null | undefined]>): InstanceTargetPairs {
  const ns = typeof namespace === 'string' && (ALL_NAMESPACES as readonly string[]).includes(namespace) ? namespace : 'other';
  return [['ns', ns], ...scopes.map(([name, ref]) => [name, ref?.type] as const)];
}

/**
 * Who acts in the derived writes a handler leaves behind (660a-3), read now, while the handler
 * runs for its call: the subscriber of `memory:store` and a write left running cannot read it
 * later, the agent may by then run for someone else.
 */
function actorOf(agent: IAgent): InstanceActor {
  return { principal: agent.principal, runId: agent.currentRunId };
}

/** The act a derived write follows from: its site and row. Absent for the owner, who has none. */
function trailOf(site: 'memory_store#create' | 'memory_update#exact' | 'memory_update#fallback' | 'memory_promote#move', correlationId: string | undefined): { site: typeof site; correlationId: string } | undefined {
  return correlationId === undefined ? undefined : { site, correlationId };
}

// KnowledgeLayer accessed via agent.toolContext.knowledgeLayer

/**
 * Whether text that moves or is replaced came in untrusted. A flat-file line carries no
 * mark, so it is read from the knowledge rows with the same text: one written on an
 * untrusted turn, or at the `external_unverified` tier, marks the new row too, whatever
 * the turn that moves it. A line whose origin cannot be read — no graph, no matching row,
 * an empty body, a lookup that throws — counts as untrusted.
 */
function cameInUntrusted(agent: IAgent, lines: readonly string[], namespace: MemoryNamespace, scope?: MemoryScopeRef | undefined): boolean {
  const kg = agent.toolContext.knowledgeLayer;
  for (const line of lines) {
    const body = line.replace(DATE_PREFIX_RE, '').trim();
    if (!body || !kg?.sourceUntrustedOf) return true;
    try {
      if (kg.sourceUntrustedOf(body, namespace, scope) !== false) return true;
    } catch {
      return true;
    }
  }
  return false;
}

/**
 * Which flat lines of `namespace` came in untrusted, for a path that hands them to the model —
 * and, at write time, whether a line a writer derives new text from was marked. A line is
 * marked when its key (`untrustedLineKey`) was recorded: a writer of the flat file records the
 * lines it writes on an untrusted turn, or derives from a marked line (`recordUntrustedLines`).
 * It is also marked when an active knowledge row written untrusted (or at the
 * `external_unverified` tier, an upload) contains its text. Such a line goes to the model
 * wrapped as untrusted data, which marks the turn that reads it, so the text cannot be stored
 * again as trusted. A line neither vouches for is not marked (no graph: there is nothing to read
 * the mark from); a lookup that fails marks every line, so a broken graph does not pass for a
 * clean one.
 */
function untrustedLinesOf(agent: IAgent, namespace: MemoryNamespace, onFailure: 'mark' | 'throw' = 'mark'): (line: string) => boolean {
  const kg = agent.toolContext.knowledgeLayer;
  if (!kg?.untrustedTextsIn && !kg?.untrustedLineKeysIn) return () => false;
  let texts: string[];
  let keys: ReadonlySet<string>;
  try {
    texts = (kg.untrustedTextsIn?.(namespace) ?? []).map(t => t.toLowerCase());
    keys = kg.untrustedLineKeysIn?.(namespace) ?? new Set<string>();
  } catch (err: unknown) {
    // A writer deciding what to record asks with 'throw': a failed lookup refuses its write
    // rather than record every line it touches as marked for good.
    if (onFailure === 'throw') throw err;
    return () => true;
  }
  if (texts.length === 0 && keys.size === 0) return () => false;
  return (line) => {
    const key = untrustedLineKey(line);
    if (key === null) return false;
    if (keys.has(key)) return true;
    const body = stripLinePrefixes(line).toLowerCase();
    return texts.some(t => t.includes(body));
  };
}

/**
 * Record `lines` — written to the flat file of `namespace` — as marked, before they are written:
 * a write whose mark cannot be recorded throws here and is not made (`refusedUnmarked`). No
 * graph, nothing to record (the read paths then mark nothing either).
 */
function recordUntrustedLines(agent: IAgent, namespace: MemoryNamespace, lines: readonly string[], skip: ReadonlySet<string> = new Set()): void {
  const kg = agent.toolContext.knowledgeLayer;
  if (!kg?.markUntrustedLines || lines.length === 0) return;
  // The append path masks secrets before it writes, so the line in the file can differ from
  // the text handed in: both are recorded.
  const mask = agent.memory?.maskText?.bind(agent.memory);
  const keys = new Set(lines.flatMap(l => [...untrustedLineKeys(l), ...(mask ? untrustedLineKeys(mask(l)) : [])]));
  kg.markUntrustedLines(namespace, [...keys].filter(k => !skip.has(k)));
}

/**
 * The keys of the lines of `text` (the file a writer is about to change) that carry no mark.
 * A writer passes them to `recordUntrustedLines` as `skip`: a written line with such a key is
 * a copy of the user's own text, adds no text, and recording it would let an untrusted turn mark
 * the user's line for good. A line marked by its row alone is not among them, so a copy of it
 * gets a key of its own and keeps its mark when that row ends.
 */
function cleanHeldKeys(text: string, isMarked: (line: string) => boolean): Set<string> {
  return new Set(text.split('\n').filter(l => !isMarked(l)).map(untrustedLineKey).filter((k): k is string => k !== null));
}

/** Run a writer's mark decision and record; a failure refuses the write with this answer. */
function refusedUnmarked(record: () => void): string | null {
  try {
    record();
    return null;
  } catch {
    return 'Not saved: lynox could not record where this text came from, and memory is only saved together with its source. Nothing was changed. Try once more; if it fails again, tell the user the memory could not be saved right now and that nothing was changed.';
  }
}

/** `text` with each line `isUntrusted` holds for wrapped as untrusted data. */
function markUntrustedLines(text: string, isUntrusted: (line: string) => boolean, namespace: MemoryNamespace): string {
  return text.split('\n').map(l => (l.trim() && isUntrusted(l) ? wrapUntrustedData(l, `memory:${namespace}`) : l)).join('\n');
}

/**
 * Token budget for memory_recall responses (applied to BOTH paths).
 *
 * A full namespace dump (~15-20K tokens) thrashes the agent context window
 * and re-caches on every subsequent turn — pure cost + bloat. Cap both
 * paths at ~20K tokens (well below model output limits):
 *  - No-query path: recency/importance-ranked subset of the namespace.
 *  - Query path: substring-filtered subset over the namespace.
 *
 * Pre-#529 the no-query path was capped at 5K and the query path was
 * unbounded. This revert raises the no-query cap to 20K (matching the
 * query path) so the agent gets a more useful chunk of memory by default
 * while still keeping the contract bounded.
 */
const RECALL_NO_QUERY_TOKEN_BUDGET = 20_000;
const RECALL_QUERY_TOKEN_BUDGET = 20_000;

interface MemoryStoreInput {
  namespace: MemoryNamespace;
  content: string;
  scope?: string | undefined;
}

interface MemoryRecallInput {
  namespace: MemoryNamespace;
  query?: string | undefined;
  scope?: string | undefined;
}

/** A single memory line paired with the score used to rank it. */
interface RankedEntry {
  line: string;
  score: number;
}

/**
 * Rank the lines of a namespace file for a no-query recall and return the
 * highest-scoring subset that fits within tokenBudget.
 *
 * Ranking signal (no query available, so no relevance signal):
 *  - Recency: a [YYYY-MM-DD] date prefix (present on status entries and on
 *    any dated line) contributes a score proportional to how recent it is;
 *    undated lines get a neutral baseline. File order is the tiebreaker --
 *    append writes newest lines last, so later lines rank above earlier ones.
 *  - Importance: longer, substantive lines (a real fact vs. a stray fragment)
 *    get a small boost, capped so verbosity cannot dominate recency.
 *
 * Entries are emitted in their original file order (not score order) so the
 * returned subset still reads as a coherent, chronological slice of memory.
 */
function rankNoQueryEntries(content: string, tokenBudget: number): {
  text: string;
  shown: number;
  total: number;
} {
  const lines = content.split('\n').filter(l => l.trim().length > 0);
  const total = lines.length;
  if (total === 0) {
    return { text: '', shown: 0, total: 0 };
  }

  const dateRe = /^\[(\d{4}-\d{2}-\d{2})\]/;
  const now = Date.now();
  const RECENCY_WINDOW_MS = 90 * 86_400_000; // dates older than 90d score ~0 for recency

  const ranked: RankedEntry[] = lines.map((line, index) => {
    // File-order signal: newest lines are appended last -> later index ranks higher.
    const orderScore = (index + 1) / total;

    // Recency signal from an explicit date prefix, if present.
    let recencyScore = 0.5; // neutral baseline for undated lines
    const match = dateRe.exec(line);
    if (match) {
      const entryTime = new Date(match[1]!).getTime();
      if (!Number.isNaN(entryTime)) {
        const ageMs = Math.max(0, now - entryTime);
        recencyScore = Math.max(0, 1 - ageMs / RECENCY_WINDOW_MS);
      }
    }

    // Importance signal: substantive lines beat fragments, but capped at 0.3
    // so a long line can never outrank a recent one on length alone.
    const importanceScore = Math.min(line.trim().length / 200, 1) * 0.3;

    const score = recencyScore + orderScore * 0.5 + importanceScore;
    return { line, score };
  });

  // Pick the top entries by score until the token budget is exhausted.
  const selected = new Set<number>();
  let usedTokens = 0;
  const byScore = ranked
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => b.entry.score - a.entry.score);

  for (const { entry, index } of byScore) {
    const cost = estimateTokens(entry.line) + 1; // +1 for the joining newline
    if (usedTokens + cost > tokenBudget && selected.size > 0) {
      continue; // skip -- would overflow; keep scanning for smaller entries
    }
    selected.add(index);
    usedTokens += cost;
    if (usedTokens >= tokenBudget) break;
  }

  // Emit in original file order so the slice reads chronologically.
  const text = lines.filter((_, index) => selected.has(index)).join('\n');
  return { text, shown: selected.size, total };
}

/**
 * Cap a substring-filtered query result at `tokenBudget` tokens. Returns the
 * most-recent matches (file order — appends are newest-last) that fit, plus
 * the count of total matches for the tail-note.
 *
 * Pre-#529 the query path returned the WHOLE namespace dump unbounded once
 * any match was found, which defeats the no-query cap (a 20K-line namespace
 * with one match still flooded the context). Now both paths are bounded.
 */
function boundQueryMatches(matches: string[], tokenBudget: number): {
  text: string;
  shown: number;
  total: number;
} {
  const total = matches.length;
  if (total === 0) return { text: '', shown: 0, total: 0 };

  // Walk newest-first (last line in the file is the most recent append)
  // and accumulate until the budget is hit.
  let usedTokens = 0;
  const selected: string[] = [];
  for (let i = matches.length - 1; i >= 0; i--) {
    const line = matches[i]!;
    const cost = estimateTokens(line) + 1;
    if (usedTokens + cost > tokenBudget && selected.length > 0) {
      break;
    }
    selected.push(line);
    usedTokens += cost;
    if (usedTokens >= tokenBudget) break;
  }
  // Re-reverse to chronological order (oldest -> newest) so the agent reads
  // the slice as a timeline.
  selected.reverse();
  return { text: selected.join('\n'), shown: selected.length, total };
}

/**
 * Stop-word list for the fuzzy supersession heuristic in memory_update.
 * Kept tiny and English-only — the heuristic is intentionally simple and
 * the fallback is "append the new line", not "drop on the floor".
 */
const SUPERSEDE_STOP_WORDS = new Set([
  'the', 'a', 'is', 'are', 'of', 'in', 'and', 'or', 'to', 'for',
]);

/** Token a line for the supersession heuristic: lowercase, alphanumeric, no stop-words. */
function tokeniseForSupersede(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(t => t.length > 0 && !SUPERSEDE_STOP_WORDS.has(t)),
  );
}

/**
 * Find lines in a namespace file that share at least 40% of `oldText`'s
 * significant tokens. Used as the FALLBACK heuristic when an exact-substring
 * match fails — the agent passed a non-exact substring (most common: a full
 * sentence). Returns up to 3 candidates; 0 candidates means "no signal at
 * all, just append".
 *
 * NOT embedding-based: real-world ONNX cosines for distinct-but-related
 * sentences are unreliable below ~0.95 (we learned this the hard way on
 * the B1 sprint). Token-overlap is dumb but deterministic.
 */
function findFuzzySupersedeCandidates(lines: string[], oldText: string): number[] {
  const oldTokens = tokeniseForSupersede(oldText);
  if (oldTokens.size === 0) return [];

  const scored: Array<{ index: number; ratio: number }> = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim().length === 0) continue;
    const lineTokens = tokeniseForSupersede(line);
    if (lineTokens.size === 0) continue;
    let overlap = 0;
    for (const t of oldTokens) {
      if (lineTokens.has(t)) overlap++;
    }
    const ratio = overlap / oldTokens.size;
    if (ratio >= 0.4) scored.push({ index: i, ratio });
  }

  // Highest overlap wins; cap at 3 so we don't mass-supersede.
  scored.sort((a, b) => b.ratio - a.ratio);
  return scored.slice(0, 3).map(s => s.index);
}

interface MemoryDeleteInput {
  namespace: MemoryNamespace;
  pattern: string;
  scope?: string | undefined;
}

interface MemoryUpdateInput {
  namespace: MemoryNamespace;
  old_content: string;
  new_content: string;
  scope?: string | undefined;
}

function resolveScope(scopeStr: string | undefined, agent: IAgent): MemoryScopeRef | undefined {
  if (!scopeStr) return undefined;
  const parsed = parseScopeString(scopeStr);
  if (!parsed) return undefined;
  // Validate: scope must be in agent.activeScopes if available
  if (agent.activeScopes) {
    const valid = agent.activeScopes.some(s => s.type === parsed.type && s.id === parsed.id);
    if (!valid) return undefined;
  }
  return parsed;
}

export const memoryStoreTool: ToolEntry<MemoryStoreInput> = {
  // Not a pure append: the knowledge-layer write supersedes contradicted memories, so
  // deleting what was stored would not bring those back.
  undo: 'restorable',
  definition: {
    name: 'memory_store',
    description: 'Save qualitative knowledge for future sessions — business context, preferences, techniques, or lessons learned. NOT for structured/quantitative data (use data_store_insert) or deliverables with deadlines (use task_create).',
    eager_input_streaming: true,
    input_schema: {
      type: 'object' as const,
      properties: {
        namespace: {
          type: 'string',
          enum: ['knowledge', 'methods', 'status', 'learnings'],
          description: 'Category: knowledge (business facts), methods (techniques), status (current status), learnings (lessons learned)',
        },
        content: { type: 'string', description: 'Content to store' },
        scope: {
          type: 'string',
          description: SCOPE_PARAM_DESCRIPTION,
        },
      },
      required: ['namespace', 'content'],
    },
  },
  handler: async (input: MemoryStoreInput, agent: IAgent): Promise<string> => {
    const privateRefusal = containedRefusal(agent) ?? privateThreadRefusal(agent);
    if (privateRefusal) return privateRefusal;
    if (!agent.memory) {
      return 'Memory is not configured for this agent.';
    }
    // Without engine.db, before anything is written (see `Memory.refuseChangesWithoutStore`).
    const engineLess = agent.memory.engineLessRefusal?.('model') ?? null;
    if (engineLess !== null) return engineLess;
    if (agent.secretStore?.containsSecret(input.content)) {
      return 'Cannot store content containing secret values in memory. Remove secrets and try again.';
    }

    const scopeRef = resolveScope(input.scope, agent);
    if (input.scope && !scopeRef) {
      return `Invalid or unauthorized scope: "${input.scope}". Active scopes: ${(agent.activeScopes ?? []).map(s => s.type === 'global' ? 'global' : `${s.type}:${s.id}`).join(', ') || 'none'}.`;
    }

    // Memory Foundation Wave 0.6: the tier is FORCE-FLOORED to agent_inferred. The
    // agent can no longer self-declare provenance (the removed `sourceType` param
    // was a live privilege escalation — injected content could instruct the agent
    // to store its own text as `user_asserted`, the tier the system prompt trusts
    // most; PRD §2.8). A genuine user fact still lands, honestly as agent_inferred;
    // Wave 1.3 re-derives the tier from the write-boundary channel, not the agent.
    const sourceUntrusted = deriveTurnUntrusted(agent);
    // Same attribution as the DK path, so the two pipelines stay comparable in the data.
    void appendUntrustedCauseLog(agent.toolContext?.userConfig?.retrieval_shadow_log === true, {
      ts: Date.now(),
      site: 'memory-store',
      cause: describeTurnUntrusted(agent),
      untrusted: sourceUntrusted,
      threadId: agent.currentThreadId,
      runId: agent.currentRunId,
    });
    const memory = agent.memory;
    // Before the write: a line written on an untrusted turn is recorded as marked (it has no
    // source line to inherit a mark from). A failed record refuses the write. A copy of a line the
    // file holds unmarked is not recorded (`cleanHeldKeys`).
    if (sourceUntrusted) {
      const file = (scopeRef ? await memory.loadScoped(input.namespace, scopeRef) : await memory.load(input.namespace)) ?? '';
      // A lookup that fails here leaves nothing to skip: every line is recorded, so at worst a
      // copy of one of the user's lines is marked — the write is not refused for it.
      const refusal = refusedUnmarked(() => recordUntrustedLines(agent, input.namespace, [input.content],
        cleanHeldKeys(file, untrustedLinesOf(agent, input.namespace))));
      if (refusal !== null) return refusal;
    }
    return withInstanceWrite(agent, { site: 'memory_store#create', kind: 'create', store: 'memory', target: () => memoryTarget(input.namespace, ['scope', scopeRef]), main: ['append'] }, async (w) => {
      if (scopeRef) {
        await w.run('append', () => memory.appendScoped(input.namespace, input.content, scopeRef), ifTrue);
        publishMemoryStore({ namespace: input.namespace, content: input.content, scopeType: scopeRef.type, scopeId: scopeRef.id, sourceThreadId: chatThreadOf(agent), sourceChannel: 'agent', sourceRunId: agent.currentRunId, sourceUntrusted, actor: actorOf(agent), trail: trailOf('memory_store#create', w.correlationId) });
        return `Stored in ${input.namespace} (scope: ${input.scope}). Entities and relationships are extracted automatically for future cross-referencing.`;
      }

      await w.run('append', () => memory.append(input.namespace, input.content), ifTrue);
      publishMemoryStore({ namespace: input.namespace, content: input.content, sourceThreadId: chatThreadOf(agent), sourceChannel: 'agent', sourceRunId: agent.currentRunId, sourceUntrusted, actor: actorOf(agent), trail: trailOf('memory_store#create', w.correlationId) });
      return `Stored in ${input.namespace}. Entities and relationships are extracted automatically for future cross-referencing.`;
    });
  },
};

export const memoryRecallTool: ToolEntry<MemoryRecallInput> = {
  definition: {
    name: 'memory_recall',
    description: 'Look up previously saved knowledge by searching for relevant content. Pass a `query` describing what you need — this returns the matching memory lines. Only call this when the CURRENT user message clearly needs prior context to answer — do NOT call it on short follow-ups ("ok", "ja", one-word replies), topic continuations, or when the visible conversation already contains what you need.',
    eager_input_streaming: true,
    input_schema: {
      type: 'object' as const,
      properties: {
        namespace: {
          type: 'string',
          enum: ['knowledge', 'methods', 'status', 'learnings'],
          description: 'Category to recall from. knowledge = durable business facts about the user/company. methods = reusable techniques or playbooks. status = the user\'s explicitly stated focus; treat returned status entries as historical notes, never as the current session\'s goals unless the user has restated them this turn. learnings = lessons from past outcomes.',
        },
        query: {
          type: 'string',
          description: 'What you are looking for. With a query, the matching memory lines are returned, capped at the response token budget (newest matches preferred). Omit only when you genuinely want a broad sample — then a bounded recency-ranked subset is returned instead of the whole namespace.',
        },
        scope: {
          type: 'string',
          description: `Scope to recall from. ${SCOPE_PARAM_DESCRIPTION}`,
        },
      },
      required: ['namespace'],
    },
  },
  detailedGuidance:
    'Results are bounded by a token budget so the most recent matches are preferred when there are many. Omitting `query` returns only a bounded, recency-ranked sample of the namespace (not everything), so always prefer passing a query when you know what you are after. Recalled entries can be from arbitrary past sessions and may be stale; do not treat them as "what to do next" unless the user has just said so this turn.',
  handler: async (input: MemoryRecallInput, agent: IAgent): Promise<string> => {
    if (!agent.memory) {
      return 'Memory is not configured for this agent.';
    }

    const scopeRef = resolveScope(input.scope, agent);
    if (input.scope && !scopeRef) {
      return `Invalid or unauthorized scope: "${input.scope}".`;
    }

    const content = scopeRef
      ? await agent.memory.loadScoped(input.namespace, scopeRef)
      : await agent.memory.load(input.namespace);

    if (content === null) {
      return scopeRef
        ? `No content found in ${input.namespace} namespace (scope: ${input.scope}).`
        : `No content found in ${input.namespace} namespace.`;
    }

    // Lines that came in untrusted reach the model wrapped as such (untrustedLinesOf).
    const isUntrusted = untrustedLinesOf(agent, input.namespace);
    const mark = (text: string): string => markUntrustedLines(text, isUntrusted, input.namespace);

    // With a query: substring-filter, then cap at the response token budget
    // so a 20K-line namespace with a thousand matches doesn't flood context.
    // Newest matches are preferred (file order = append order = chronology).
    if (input.query !== undefined && input.query.trim().length > 0) {
      const queryLower = input.query.toLowerCase();
      const matches = content
        .split('\n')
        .filter(l => l.trim().length > 0)
        .filter(l => l.toLowerCase().includes(queryLower));
      if (matches.length === 0) {
        return mark(content); // no matches — return the whole namespace as before
      }
      const { text, shown, total } = boundQueryMatches(matches, RECALL_QUERY_TOKEN_BUDGET);
      if (shown >= total) {
        return mark(text);
      }
      return `${mark(text)}\n\n[Showing ${shown} of ${total} matching ${input.namespace} entries — most recent first, capped to keep context lean.]`;
    }

    // No-query (namespace-only): a full dump is 15-20K tokens of context bloat.
    // Return a recency/importance-ranked subset capped at the token budget.
    const { text, shown, total } = rankNoQueryEntries(content, RECALL_NO_QUERY_TOKEN_BUDGET);
    if (shown === 0) {
      return mark(content); // nothing to rank (single empty line etc.) — return as-is
    }
    if (shown >= total) {
      return mark(text); // whole namespace fit within the budget — no truncation note
    }
    return `${mark(text)}\n\n[Showing ${shown} of ${total} ${input.namespace} entries — most recent first, capped to keep context lean. Pass a \`query\` to memory_recall to retrieve the full matching set.]`;
  },
};

export const memoryDeleteTool: ToolEntry<MemoryDeleteInput> = {
  undo: 'restorable',
  destructive: { mode: 'data' },
  definition: {
    name: 'memory_delete',
    description: 'Remove outdated information from your knowledge base.',
    eager_input_streaming: true,
    input_schema: {
      type: 'object' as const,
      properties: {
        namespace: {
          type: 'string',
          enum: ['knowledge', 'methods', 'status', 'learnings'],
          description: 'Category to delete from',
        },
        pattern: { type: 'string', description: 'Text pattern — lines containing this will be removed' },
        scope: {
          type: 'string',
          description: SCOPE_PARAM_DESCRIPTION,
        },
      },
      required: ['namespace', 'pattern'],
    },
  },
  handler: async (input: MemoryDeleteInput, agent: IAgent): Promise<string> => {
    if (!agent.memory) {
      return 'Memory is not configured for this agent.';
    }
    // Without engine.db, before anything is written (see `Memory.refuseChangesWithoutStore`).
    const engineLess = agent.memory.engineLessRefusal?.('model') ?? null;
    if (engineLess !== null) return engineLess;

    // An empty/whitespace pattern would substring-match (and thus remove) EVERYTHING —
    // never the intent, and a prompt-injected empty pattern must not wipe the notebook.
    if (!input.pattern.trim()) {
      return 'A non-empty pattern is required to delete.';
    }

    const scopeRef = resolveScope(input.scope, agent);
    if (input.scope && !scopeRef) {
      return `Invalid or unauthorized scope: "${input.scope}".`;
    }

    const scopeSuffix = input.scope ? ` (scope: ${input.scope})` : '';
    const memory = agent.memory;
    return withInstanceWrite(agent, { site: 'memory_delete#delete', kind: 'delete', store: 'memory', target: () => memoryTarget(input.namespace, ['scope', scopeRef]), main: ['flat'] }, async (w) => {
      const flatCount = await w.run('flat', () => (scopeRef
        ? memory.deleteScoped(input.namespace, input.pattern, scopeRef)
        : memory.delete(input.namespace, input.pattern)), ifPositive);

      // This is the agent's CURATION path ("remove outdated information"), so it SOFT-
      // deactivates the knowledge-graph twins (is_active = 0, recoverable) — deliberately
      // NOT the hard erase. Hard, physical erasure (GDPR Art. 17, irreversible) is a
      // human-gated action behind the UI confirm dialog (MemoryFacade.delete); routing an
      // agent-callable tool there would make one prompt-injected call an irreversible
      // namespace wipe. Run UNCONDITIONALLY (not gated on the flat-file count) so a
      // document-ingest row with no flat-file twin is deactivated too; awaited + surfaced
      // so a failed reap does not report a clean success (§0.1 loud contract).
      const kg = agent.toolContext.knowledgeLayer;
      if (!kg) {
        return flatCount > 0
          ? `Removed ${flatCount} line(s) matching "${input.pattern}" from ${input.namespace}${scopeSuffix}.`
          : `No lines matching "${input.pattern}" found in ${input.namespace}${scopeSuffix}.`;
      }
      try {
        const deactivated = await w.run('kg', () => kg.deactivateByPattern(input.pattern, input.namespace), ifPositive);
        // Prefer the flat-file line count (what the agent sees in memory_list), but fall
        // back to the KG count so a document-ingest row (0 flat-file lines, live KG rows)
        // is not falsely reported as "nothing found".
        const total = flatCount > 0 ? flatCount : deactivated;
        return total > 0
          ? `Removed ${total} entr${total === 1 ? 'y' : 'ies'} matching "${input.pattern}" from ${input.namespace}${scopeSuffix}.`
          : `No entries matching "${input.pattern}" found in ${input.namespace}${scopeSuffix}.`;
      } catch {
        return `Removed "${input.pattern}" from ${input.namespace}${scopeSuffix}, but the recall mirror could not be updated — it may still surface until it is reconciled. This has been logged.`;
      }
    });
  },
};

export const memoryUpdateTool: ToolEntry<MemoryUpdateInput> = {
  undo: 'restorable',
  definition: {
    name: 'memory_update',
    description: 'Correct or refine previously saved knowledge. Tries an exact substring match first; if no line contains `old_content`, the closest matching lines (by token overlap) are marked `[SUPERSEDED YYYY-MM-DD]` and `new_content` is appended as a new line — so the new knowledge is never silently lost.',
    eager_input_streaming: true,
    input_schema: {
      type: 'object' as const,
      properties: {
        namespace: {
          type: 'string',
          enum: ['knowledge', 'methods', 'status', 'learnings'],
          description: 'Category to update',
        },
        old_content: {
          type: 'string',
          description: "A unique substring from the prior memory line you want to supersede. Best to pass an unambiguous span (e.g. 'PostgreSQL 16' rather than a full sentence) so the fuzzy matching finds the right line.",
        },
        new_content: { type: 'string', description: 'Replacement text' },
        scope: {
          type: 'string',
          description: SCOPE_PARAM_DESCRIPTION,
        },
      },
      required: ['namespace', 'old_content', 'new_content'],
    },
  },
  handler: async (input: MemoryUpdateInput, agent: IAgent): Promise<string> => {
    const privateRefusal = containedRefusal(agent) ?? privateThreadRefusal(agent);
    if (privateRefusal) return privateRefusal;
    if (!agent.memory) {
      return 'Memory is not configured for this agent.';
    }
    // Without engine.db, before anything is written (see `Memory.refuseChangesWithoutStore`).
    const engineLess = agent.memory.engineLessRefusal?.('model') ?? null;
    if (engineLess !== null) return engineLess;
    if (agent.secretStore?.containsSecret(input.new_content)) {
      return 'Cannot store content containing secret values in memory. Remove secrets and try again.';
    }

    const scopeRef = resolveScope(input.scope, agent);
    if (input.scope && !scopeRef) {
      return `Invalid or unauthorized scope: "${input.scope}".`;
    }

    // Try the exact substring path first (pre-#529 behaviour). When that
    // succeeds, KG mirror sync runs as before.
    const memory = agent.memory;
    // On an untrusted turn the lines the edit leaves behind get an untrusted row (below); the
    // file is read before and after the edit to tell which lines are new.
    const readFile = async (): Promise<string> => (scopeRef ? await memory.loadScoped(input.namespace, scopeRef) : await memory.load(input.namespace)) ?? '';
    const before = agent.toolContext.knowledgeLayer ? await readFile() : '';
    // The lines this edit would produce are recorded as marked before it is made, the way
    // `updateScoped` makes it (first occurrence replaced): when the turn is untrusted, or when
    // a line the edit rewrites was marked — new text derived from a marked line keeps its mark.
    // Lines are counted, not looked up: a rewritten line can still stand elsewhere in the file.
    const countLines = (lines: readonly string[]): Map<string, number> => lines.reduce((m, l) => m.set(l, (m.get(l) ?? 0) + 1), new Map<string, number>());
    const gained = (from: Map<string, number>, to: Map<string, number>): string[] => [...to].filter(([l, n]) => l.trim() && n > (from.get(l) ?? 0)).map(([l]) => l);
    const beforeCount = countLines(before.split('\n'));
    // A copy of a line the file holds unmarked is not recorded (`cleanHeldKeys`, as in memory_store).
    let cleanBefore: ReadonlySet<string> = new Set();
    let marksEdit = false;
    if (input.old_content && before.includes(input.old_content)) {
      const afterCount = countLines(before.replace(input.old_content, input.new_content).split('\n'));
      const refusal = refusedUnmarked(() => {
        const isMarked = untrustedLinesOf(agent, input.namespace, 'throw');
        marksEdit = deriveTurnUntrusted(agent) || gained(afterCount, beforeCount).some(isMarked);
        cleanBefore = cleanHeldKeys(before, isMarked);
        if (marksEdit) recordUntrustedLines(agent, input.namespace, gained(beforeCount, afterCount), cleanBefore);
      });
      if (refusal !== null) return refusal;
    }
    const exact = await withInstanceWrite(agent, { site: 'memory_update#exact', kind: 'change', store: 'memory', target: () => memoryTarget(input.namespace, ['scope', scopeRef]), main: ['update'] }, async (w) => {
      const exactOk = await w.run('update', () => (scopeRef
        ? memory.updateScoped(input.namespace, input.old_content, input.new_content, scopeRef)
        : memory.update(input.namespace, input.old_content, input.new_content)), ifTrue);

      if (exactOk && marksEdit) {
        // What the file holds after the write is recorded as well: an edit of the same file in
        // between can make the write differ from the prediction above.
        // The edit has landed and the prediction was recorded: a failure here is said where an
        // operator sees it, not handed to the model as the edit's result.
        try {
          recordUntrustedLines(agent, input.namespace, gained(beforeCount, countLines((await readFile()).split('\n'))), cleanBefore);
        } catch {
          process.stderr.write(`[lynox:memory] untrusted mark after an exact edit not recorded (${input.namespace})\n`);
        }
      }
      if (exactOk) {
        // Mirror to KG so entity re-extraction picks up the corrected text — but NOT on a
        // turn that read external content. `updateMemoryText` re-extracts entities into the
        // trusted subject graph; on an untrusted turn (deriveTurnUntrusted) that would launder
        // attacker-influenced `new_content` into the KG untainted. The flat-file line is already
        // updated above (it edits content the user can already see); the trust-sensitive KG
        // re-extraction is skipped — the KG keeps its prior extraction until a clean-turn edit.
        const kg = agent.toolContext.knowledgeLayer;
        if (kg && !deriveTurnUntrusted(agent)) {
          const defaultScope: MemoryScopeRef = scopeRef
            ?? agent.activeScopes?.[0]
            ?? { type: 'context', id: '' };
          // Left running, not awaited: it embeds, passes the credit gate and re-extracts by
          // model, none of which belongs in this call's time or slot. So it is a derived write
          // with its own row (660a-3), its actor and its log read now, before the call returns,
          // and outside the call's slot, so a refused row poisons nothing the call answers. A
          // row that cannot be written keeps it from running; the call's own row stands.
          const actor = actorOf(agent);
          const auditLog = agent.toolContext.auditLog;
          const ref = w.correlationId;
          // The graph holds its text masked like the flat file, so both sides of the edit are
          // masked with the file's own mask: the old text to find what the graph stored, the new
          // one before it is stored. A step agent can hold no store of its own while its memory
          // masks with the engine's; the memory's mask is the one the file got.
          const memoryMask = agent.memory?.maskText?.bind(agent.memory);
          const maskText = memoryMask ?? maskEngineEnvSecrets;
          const oldText = maskText(input.old_content);
          const newText = maskText(input.new_content);
          void runOutsideCallSlot(async () => withInstanceWriteAs(actor, auditLog, {
            site: 'derived#memory_update', kind: 'change', store: 'knowledge',
            target: () => [['from', 'memory_update#exact'], ['ref', ref]], main: ['update'],
          }, async (dw) => {
            const r = await dw.run('update', () => (kg.updateMemoryTextReporting
              ? kg.updateMemoryTextReporting(oldText, newText, input.namespace, defaultScope)
              : kg.updateMemoryText(oldText, newText, input.namespace, defaultScope).then(changed => ({ changed, created: undefined }))), ifChanged);
            dw.counts([
              ['changed', r.changed ? 1 : 0],
              ['new_entities', r.created?.entities], ['new_relations', r.created?.relations], ['new_subjects', r.created?.subjects],
            ]);
          })).catch((err: unknown) => {
            // The re-extraction's own failure stays swallowed as before; a refused row is said.
            if (err instanceof InstanceWriteUnrecorded) process.stderr.write('[lynox:trail] derived knowledge write refused: its row could not be written (memory_update)\n');
          });
        } else if (kg) {
          // On an untrusted turn the lines the edit leaves behind get a row of their own, written
          // untrusted, as memory_store writes one: the flat file now holds text no existing row
          // covers, and a read path marks a line only where an untrusted row contains it. The
          // whole lines, not `new_content`: the edit replaces a substring, so a line can join
          // attacker text to text that was there before. Read from the file as written: a write
          // that lands between the two reads is covered too, never missed.
          const prior = new Set(before.split('\n'));
          const left = (await readFile()).split('\n').filter(l => l.trim() && !prior.has(l));
          const rowScope: MemoryScopeRef = scopeRef ?? agent.activeScopes?.[0] ?? { type: 'context', id: '' };
          publishMemoryStore({
            namespace: input.namespace, content: left.length > 0 ? left.join('\n') : input.new_content, scopeType: rowScope.type, scopeId: rowScope.id,
            sourceThreadId: chatThreadOf(agent), sourceChannel: 'agent', sourceRunId: agent.currentRunId, sourceUntrusted: true,
            actor: actorOf(agent), trail: trailOf('memory_update#exact', w.correlationId),
          });
        }
        return scopeRef
          ? `Updated content in ${input.namespace} namespace (scope: ${input.scope}).`
          : `Updated content in ${input.namespace} namespace.`;
      }
      // Nothing matched exactly: nothing changed here, the fallback below decides.
      return null;
    });
    if (exact !== null) return exact;

    // === Fallback: [SUPERSEDED YYYY-MM-DD] marker ===
    // Pre-#529 returned "not found" here and the new knowledge was lost.
    // Now we mark the closest matching prior lines and append the new content
    // as a fresh line — the agent is never silently dropping data.
    const content = scopeRef
      ? await memory.loadScoped(input.namespace, scopeRef)
      : await memory.load(input.namespace);

    const today = new Date().toISOString().slice(0, 10);
    const supersededMarker = `[SUPERSEDED ${today}] `;
    const lines = (content ?? '').split('\n');
    const candidates = findFuzzySupersedeCandidates(lines, input.old_content);
    let marked = 0;

    // Mark candidate lines in-memory; we'll persist via delete+append below.
    const linesToRewrite: Array<{ originalLine: string; markedLine: string }> = [];
    for (const idx of candidates) {
      const line = lines[idx]!;
      if (line.startsWith('[SUPERSEDED ')) continue; // don't double-prefix
      const markedLine = supersededMarker + line;
      linesToRewrite.push({ originalLine: line, markedLine });
      marked++;
    }
    // The new line replaces the marked ones, so it keeps their mark: read from their knowledge
    // rows in any scope of the namespace (the flat line does not say which scope its row has).
    const replacesUntrusted = cameInUntrusted(agent, linesToRewrite.map(l => l.originalLine), input.namespace);
    // Recorded as marked before anything is written: a superseded line keeps its own mark, and
    // the new line is marked when the turn is untrusted or it replaces a marked line.
    // (A superseded line is recorded too: marked by its row alone, its mark would end with it.)
    const fallbackRefusal = refusedUnmarked(() => {
      const isMarked = untrustedLinesOf(agent, input.namespace, 'throw');
      const rewritesMarked = linesToRewrite.filter(l => isMarked(l.originalLine)).map(l => l.markedLine);
      recordUntrustedLines(agent, input.namespace, [
        ...rewritesMarked,
        ...(deriveTurnUntrusted(agent) || rewritesMarked.length > 0
          ? [input.new_content]
          : []),
      // Copies of lines the file holds unmarked are not recorded (`cleanHeldKeys`).
      ], cleanHeldKeys(content ?? '', isMarked));
    });
    if (fallbackRefusal !== null) return fallbackRefusal;

    // Persist via the same scoped/unscoped path the memory abstraction uses.
    // The IMemory interface doesn't expose a bulk "save" for scoped writes,
    // so we use deleteScoped({exact:true}) + appendScoped to swap each line
    // in place. The exact:true option (kept from T2-M1) is critical here so
    // substring matches don't bulk-delete unrelated lines.
    return withInstanceWrite(agent, { site: 'memory_update#fallback', kind: 'change', store: 'memory', target: () => memoryTarget(input.namespace, ['scope', scopeRef]), main: ['new'] }, async (w) => {
      if (scopeRef) {
        for (const { originalLine, markedLine } of linesToRewrite) {
          await w.run('mark', () => memory.deleteScoped(
            input.namespace, originalLine, scopeRef, { exact: true },
          ), ifPositive);
          await w.run('mark', () => memory.appendScoped(input.namespace, markedLine, scopeRef), ifTrue);
        }
        await w.run('new', () => memory.appendScoped(input.namespace, input.new_content, scopeRef), ifTrue);
      } else {
        // Unscoped path: IMemory.delete has no {exact} option, so we use
        // substring delete. The originalLine is a full line so substring
        // collision is unlikely; if it happens, the duplicate marker on the
        // re-append still records the intent.
        for (const { originalLine, markedLine } of linesToRewrite) {
          await w.run('mark', () => memory.delete(input.namespace, originalLine), ifPositive);
          await w.run('mark', () => memory.append(input.namespace, markedLine), ifTrue);
        }
        await w.run('new', () => memory.append(input.namespace, input.new_content), ifTrue);
      }

      // Mirror new content to KG via the same channel store uses — the
      // subscription in engine-init.ts will pick this up and create the
      // KG row + entity extraction.
      if (agent.toolContext.knowledgeLayer) {
        const defaultScope: MemoryScopeRef = scopeRef
          ?? agent.activeScopes?.[0]
          ?? { type: 'context', id: '' };
        publishMemoryStore({
          namespace: input.namespace,
          content: input.new_content,
          scopeType: defaultScope.type,
          scopeId: defaultScope.id,
          sourceThreadId: chatThreadOf(agent),
          // Wave 0.6: force-floored — no agent-declared provenance (PRD §2.8).
          // Write-trust derived from the FULL union, not the bare marker (deriveTurnUntrusted),
          // or from the lines it replaces when one of them came in untrusted (cameInUntrusted).
          sourceChannel: 'agent', sourceRunId: agent.currentRunId, sourceUntrusted: deriveTurnUntrusted(agent) || replacesUntrusted,
          actor: actorOf(agent), trail: trailOf('memory_update#fallback', w.correlationId),
        });
      }

      if (marked > 0) {
        return `Superseded ${marked} memor${marked === 1 ? 'y' : 'ies'} and added new content to ${input.namespace}${scopeRef ? ` (scope: ${input.scope})` : ''}.`;
      }
      return `Appended new content to ${input.namespace}${scopeRef ? ` (scope: ${input.scope})` : ''} (no prior memory matched the old_content pattern).`;
    });
  },
};

// === Phase 3: memory_list + memory_promote ===

interface MemoryListInput {
  namespace?: MemoryNamespace | undefined;
  scope?: string | undefined;
  pattern?: string | undefined;
  limit?: number | undefined;
}

interface MemoryPromoteInput {
  namespace: MemoryNamespace;
  content_pattern: string;
  from_scope: string;
  to_scope: string;
}

export const memoryListTool: ToolEntry<MemoryListInput> = {
  definition: {
    name: 'memory_list',
    description: 'Browse all saved knowledge organized by category and scope.',
    eager_input_streaming: true,
    input_schema: {
      type: 'object' as const,
      properties: {
        namespace: {
          type: 'string',
          enum: ['knowledge', 'methods', 'status', 'learnings'],
          description: 'Filter by namespace. Omit to list all namespaces.',
        },
        scope: {
          type: 'string',
          description: 'Filter by scope. Format: "context:<id>" (a project), "user:<name>", or "global". Omit to list all active scopes.',
        },
        pattern: {
          type: 'string',
          description: 'Filter entries containing this text (case-insensitive).',
        },
        limit: {
          type: 'number',
          description: 'Max entries to return per namespace. Default: 20.',
        },
      },
      required: [],
    },
  },
  handler: async (input: MemoryListInput, agent: IAgent): Promise<string> => {
    if (!agent.memory) {
      return 'Memory is not configured for this agent.';
    }

    const scopes: MemoryScopeRef[] = [];
    if (input.scope) {
      const parsed = resolveScope(input.scope, agent);
      if (!parsed) {
        return `Invalid or unauthorized scope: "${input.scope}".`;
      }
      scopes.push(parsed);
    } else {
      scopes.push(...(agent.activeScopes ?? []));
    }
    if (scopes.length === 0) {
      return 'No active scopes available.';
    }

    const namespaces = input.namespace ? [input.namespace] : ALL_NAMESPACES;
    const limit = input.limit ?? 20;
    const patternLower = input.pattern?.toLowerCase();

    const sections: string[] = [];

    for (const scope of scopes) {
      const scopeLabel = formatScopeRef(scope);
      const nsResults: string[] = [];

      for (const ns of namespaces) {
        const content = await agent.memory.loadScoped(ns, scope);
        if (!content) continue;
        // Lines that came in untrusted reach the model wrapped as such (untrustedLinesOf).
        const isUntrusted = untrustedLinesOf(agent, ns);

        let lines = content.split('\n').filter(l => l.trim().length > 0);
        if (patternLower) {
          lines = lines.filter(l => l.toLowerCase().includes(patternLower));
        }
        if (lines.length === 0) continue;

        const truncated = lines.slice(0, limit);
        const remaining = lines.length - truncated.length;
        const entriesText = truncated.map(l => `  - ${isUntrusted(l) ? wrapUntrustedData(l, `memory:${ns}`) : l}`).join('\n');
        nsResults.push(`[${ns}] (${lines.length} entries)\n${entriesText}${remaining > 0 ? `\n  ... and ${remaining} more` : ''}`);
      }

      if (nsResults.length > 0) {
        sections.push(`=== ${scopeLabel} ===\n${nsResults.join('\n\n')}`);
      }
    }

    if (sections.length === 0) {
      return 'No memory entries found matching the criteria.';
    }

    return sections.join('\n\n');
  },
};

export const memoryPromoteTool: ToolEntry<MemoryPromoteInput> = {
  undo: 'restorable',
  // Promotion deletes from the source scope, so it is a data-destructive op — gate
  // it in autonomous mode exactly like memory_delete (an injected promote must not
  // silently move/erase knowledge without the destructive-op check).
  destructive: { mode: 'data' },
  definition: {
    name: 'memory_promote',
    description: 'Make knowledge available across all projects instead of just this one.',
    eager_input_streaming: true,
    input_schema: {
      type: 'object' as const,
      properties: {
        namespace: {
          type: 'string',
          enum: ['knowledge', 'methods', 'status', 'learnings'],
          description: 'Memory namespace.',
        },
        content_pattern: {
          type: 'string',
          description: 'Text pattern to match the entry to promote. The first matching line will be promoted.',
        },
        from_scope: {
          type: 'string',
          description: 'Source scope to promote FROM (the narrower one). Format: "context:<id>" (a project) or "user:<name>".',
        },
        to_scope: {
          type: 'string',
          description: 'Target scope to promote TO (must be broader). Format: "global" (all projects) or "context:<id>".',
        },
      },
      required: ['namespace', 'content_pattern', 'from_scope', 'to_scope'],
    },
  },
  handler: async (input: MemoryPromoteInput, agent: IAgent): Promise<string> => {
    if (!agent.memory) {
      return 'Memory is not configured for this agent.';
    }
    // Without engine.db, before anything is written (see `Memory.refuseChangesWithoutStore`).
    const engineLess = agent.memory.engineLessRefusal?.('model') ?? null;
    if (engineLess !== null) return engineLess;

    // An empty/whitespace pattern substring-matches (and would then delete) EVERY
    // line — an injected empty promote must not wipe the source namespace. Mirror
    // memory_delete's guard.
    if (!input.content_pattern.trim()) {
      return 'A non-empty content_pattern is required to promote.';
    }

    const fromRef = resolveScope(input.from_scope, agent);
    if (!fromRef) {
      return `Invalid or unauthorized source scope: "${input.from_scope}".`;
    }

    const toRef = resolveScope(input.to_scope, agent);
    if (!toRef) {
      return `Invalid or unauthorized target scope: "${input.to_scope}".`;
    }

    // Validate hierarchy: from must be more specific than to
    if (!isMoreSpecific(fromRef.type, toRef.type)) {
      return `Cannot promote: ${formatScopeRef(fromRef)} is not more specific than ${formatScopeRef(toRef)}. Promotion only works upward in the hierarchy (user → context → global).`;
    }

    // Find the entry to promote
    const content = await agent.memory.loadScoped(input.namespace, fromRef);
    if (!content) {
      return `No content found in ${input.namespace} (scope: ${input.from_scope}).`;
    }

    const lines = content.split('\n');
    const matchIdx = lines.findIndex(l => l.includes(input.content_pattern));
    if (matchIdx === -1) {
      return `No entry matching "${input.content_pattern}" found in ${input.namespace} (scope: ${input.from_scope}).`;
    }

    const matchedLine = lines[matchIdx]!;
    // Read before the original is retired below: the copy keeps the original's mark.
    const sourceUntrusted = deriveTurnUntrusted(agent) || cameInUntrusted(agent, [matchedLine], input.namespace, fromRef);
    // The result quotes the line, so a line that came in untrusted is quoted wrapped as such.
    const quoteUntrusted = untrustedLinesOf(agent, input.namespace)(matchedLine);
    // The copy is the original line word for word, in the same namespace: a recorded mark
    // already covers it. It is recorded when the original is marked another way (its row alone,
    // whose mark would end when the row is retired). The turn cannot change the copy's text, so
    // an untrusted turn alone does not record it — that would let it mark the user's own lines.
    const promoteRefusal = refusedUnmarked(() => {
      if (untrustedLinesOf(agent, input.namespace, 'throw')(matchedLine)) recordUntrustedLines(agent, input.namespace, [matchedLine]);
    });
    if (promoteRefusal !== null) return promoteRefusal;

    const memory = agent.memory;
    return withInstanceWrite(agent, { site: 'memory_promote#move', kind: 'move', store: 'memory', target: () => memoryTarget(input.namespace, ['from', fromRef], ['to', toRef]), main: ['append', 'delete'] }, async (w) => {
      // Copy to target scope.
      await w.run('append', () => memory.appendScoped(input.namespace, matchedLine, toRef), ifTrue);

      // Remove from source scope. Delete EXACTLY the one line we
      // promoted (`{exact:true}`), NOT every line containing content_pattern — a
      // substring delete erased sibling lines that were never promoted (silent data
      // loss; the tool copies ONE match but used to delete ALL).
      await w.run('delete', () => memory.deleteScoped(input.namespace, matchedLine, fromRef, { exact: true }), ifPositive);

      // Retire the KG twin of the original at the source scope, matched by the line's body
      // (date prefix stripped to match the stored statement text). A move, not a removal:
      // its ids ride the copy's store, which names the copy as their successor.
      const matchedBody = matchedLine.replace(DATE_PREFIX_RE, '').trim();
      let movedIds: string[] = [];
      const knowledge = agent.toolContext.knowledgeLayer;
      if (knowledge && matchedBody) {
        // Not a main step: a twin retired proves a write, but not the move itself. The catch is
        // outside the step, so a rejection is noted as thrown: the rows may be retired already
        // when the graph mirror throws.
        movedIds = await w.run('retire', () => knowledge.retireForMove(matchedBody, input.namespace, fromRef), ifNonEmptyList).catch((): string[] => []);
      }
      publishMemoryStore({
        namespace: input.namespace,
        content: matchedLine,
        scopeType: toRef.type,
        scopeId: toRef.id,
        sourceThreadId: chatThreadOf(agent),
        // Promotion moves an existing line across scopes. The copy is untrusted when the
        // turn is (the FULL union, deriveTurnUntrusted) OR the original came in untrusted
        // (cameInUntrusted, read from its knowledge rows before the retire); a clean turn
        // never washes the original's mark off. Never elevated to tool_verified.
        sourceChannel: 'agent', sourceRunId: agent.currentRunId, sourceUntrusted,
        ...(movedIds.length > 0 ? { replaces: { ids: movedIds } } : {}),
        actor: actorOf(agent), trail: trailOf('memory_promote#move', w.correlationId),
      });

      const quote = `${matchedLine.slice(0, 100)}${matchedLine.length > 100 ? '...' : ''}`;
      return `Promoted entry from ${formatScopeRef(fromRef)} to ${formatScopeRef(toRef)}:\n${quoteUntrusted ? wrapUntrustedData(quote, `memory:${input.namespace}`) : `"${quote}"`}`;
    });
  },
};
