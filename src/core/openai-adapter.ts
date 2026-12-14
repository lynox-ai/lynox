/**
 * OpenAI-compatible adapter for non-Claude LLM providers.
 *
 * Translates between Anthropic SDK types (used by Agent) and OpenAI API format
 * (used by Mistral, Gemini, etc.). No external dependencies.
 *
 * The Agent calls `client.beta.messages.stream(params)` and iterates over
 * `BetaRawMessageStreamEvent`s. This adapter makes the same call to an
 * OpenAI-compatible endpoint and translates the SSE response on the fly.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash, randomUUID, randomBytes } from 'node:crypto';

import { getLynoxDir } from './config.js';
import { isCrossOriginHop } from './network-guard.js';
import { FixedTextError } from './error-egress.js';
import { newToolUseId } from './tool-use-id.js';
import { modelCapability, MISTRAL_EU_HOST, toMistralEuBase } from '../types/models.js';

import type {
  BetaRawMessageStreamEvent,
  BetaRawContentBlockStartEvent,
  BetaRawContentBlockDeltaEvent,
  BetaRawMessageDeltaEvent,
} from '@anthropic-ai/sdk/resources/beta/messages/messages.js';
import type Anthropic from '@anthropic-ai/sdk';

// ── Per-tenant cache-key salt ───────────────────────────────────
//
// Mistral's prompt_cache_key is a tenant-side routing hint. Without a
// salt, two tenants sharing one MISTRAL_MANAGED_API_KEY (managed-tier
// reality) and using the same logical key (e.g. "bench-x-y") would
// route to the same cache partition → cross-tenant key collision.
//
// Salt source: persistent UUID at <data-dir>/.cache-salt, where <data-dir> is
// what getLynoxDir() resolves (--data-dir, LYNOX_DATA_DIR / legacy LYNOX_DIR, ~/.lynox).
// Per-tenant because one engine process == one tenant == one data dir.
// 16 hex chars → 64-bit collision space.
// Fallback for read-only-FS: in-memory crypto.randomBytes (still
// cross-tenant-safe, just loses cache benefit across restarts).
//
// Salt only appears in outgoing request bodies to api.eu.mistral.ai —
// no console.log/debug-trace prints it.

// Module-scoped salt: one process = one tenant = one salt
// (per feedback_one_engine_per_tenant). Never refactor into an instance
// field — adapter instances per tenant don't exist in lynox's architecture.
let _cacheKeySaltMemo: string | undefined;
let _cacheSaltWarnedReadonly = false;
const SALT_HEX_RE = /^[0-9a-f]{16}$/;

export function getCacheKeySalt(): string {
  if (_cacheKeySaltMemo) return _cacheKeySaltMemo;
  // The instance data directory, `--data-dir` included, so the cache-salt
  // co-locates with the rest of the instance's data.
  const lynoxDir = getLynoxDir();
  const saltPath = path.join(lynoxDir, '.cache-salt');
  try {
    if (fs.existsSync(saltPath)) {
      const content = fs.readFileSync(saltPath, 'utf-8').trim();
      // Validate format — manual edit/corruption could otherwise leak
      // arbitrary bytes into the outgoing Mistral routing key.
      if (SALT_HEX_RE.test(content)) {
        _cacheKeySaltMemo = content;
        return _cacheKeySaltMemo;
      }
      // Bad content → fall through to regenerate.
    }
    fs.mkdirSync(lynoxDir, { recursive: true });
    const newSalt = randomUUID().replace(/-/g, '').slice(0, 16);
    try {
      // `wx` = exclusive-create. If a concurrent first-caller wins the
      // race, re-read their salt instead of overwriting → memo stays in
      // sync with disk for the whole process.
      fs.writeFileSync(saltPath, newSalt, { mode: 0o600, flag: 'wx' });
      _cacheKeySaltMemo = newSalt;
    } catch (writeErr) {
      const code = (writeErr as { code?: string }).code;
      if (code === 'EEXIST') {
        const content = fs.readFileSync(saltPath, 'utf-8').trim();
        if (SALT_HEX_RE.test(content)) {
          _cacheKeySaltMemo = content;
          return _cacheKeySaltMemo;
        }
      }
      throw writeErr;
    }
    return _cacheKeySaltMemo;
  } catch {
    if (!_cacheSaltWarnedReadonly) {
      // eslint-disable-next-line no-console
      console.warn('[openai-adapter] cache-salt persist failed (read-only FS?); using in-memory salt — cache benefit lost on restart.');
      _cacheSaltWarnedReadonly = true;
    }
    _cacheKeySaltMemo = randomBytes(8).toString('hex');
    return _cacheKeySaltMemo;
  }
}

/** @internal Test-only reset. */
export function _resetCacheKeySaltMemo(): void {
  _cacheKeySaltMemo = undefined;
  _cacheSaltWarnedReadonly = false;
}

// ── Types ───────────────────────────────────────────────────────

interface OpenAITool {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

/** A multimodal user-content part on the OpenAI chat wire. Text stays a bare
 *  string when a message has no images (byte-parity); an image turns the whole
 *  message `content` into an array of these parts. */
type OpenAIContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

interface OpenAIMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content?: string | OpenAIContentPart[] | null | undefined;
  tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }> | undefined;
  tool_call_id?: string | undefined;
}

interface OpenAIStreamChunk {
  id: string;
  choices: Array<{
    index: number;
    delta: {
      role?: string | undefined;
      // Typed as `unknown` (not `string | null`) on purpose: real OpenAI-
      // compat servers diverge from the spec — Mistral can drop a stray
      // object here during tool-call transitions, and multimodal endpoints
      // use an array of content parts. Narrowing happens at the read site
      // via `extractDeltaText` to keep the leak guard at one boundary.
      content?: unknown;
      /**
       * Reasoning channel of an OpenAI-compat reasoning model. NOT in the
       * OpenAI spec — a de-facto convention: `reasoning_content` (DeepSeek,
       * GLM/Zhipu, Qwen, and Fireworks' hosting of them) and `reasoning`
       * (OpenRouter's normalisation). Typed `unknown` for the same reason as
       * `content`: it is read through `extractDeltaText`, never coerced.
       */
      reasoning_content?: unknown;
      reasoning?: unknown;
      tool_calls?: Array<{
        index: number;
        id?: string | undefined;
        type?: string | undefined;
        function?: { name?: string | undefined; arguments?: string | undefined } | undefined;
      }> | undefined;
    };
    finish_reason?: string | null | undefined;
  }>;
  usage?: {
    prompt_tokens?: number | undefined;
    completion_tokens?: number | undefined;
    prompt_tokens_details?: { cached_tokens?: number | undefined } | undefined;
  } | undefined;
}

// ── Request Translation ─────────────────────────────────────────

/**
 * Translate Anthropic-shape `tool_choice` to the OpenAI request body field.
 *
 * Anthropic shapes:
 *   - { type: 'auto' }            → 'auto'         (model decides)
 *   - { type: 'any'  }            → 'required'     (must call one of the tools)
 *   - { type: 'tool', name: 'X' } → { type: 'function', function: { name: 'X' } }
 *
 * Returns `undefined` for malformed/unknown shapes so the caller leaves the
 * default ('auto') in place rather than sending a bogus field. T2-P2 — without
 * this map, every llm-helper / dag-planner / process-capture call that *forces*
 * a specific tool was silently downgraded to "auto", letting the model wander
 * off into freeform text and breaking the structured-extraction contract.
 */
function translateToolChoice(
  choice: unknown,
): string | { type: 'function'; function: { name: string } } | undefined {
  if (!choice || typeof choice !== 'object') return undefined;
  const c = choice as { type?: unknown; name?: unknown };
  if (c.type === 'auto') return 'auto';
  if (c.type === 'any') return 'required';
  if (c.type === 'tool' && typeof c.name === 'string' && c.name.length > 0) {
    return { type: 'function', function: { name: c.name } };
  }
  // 'none' is not in the Anthropic tool_choice union but is a valid OpenAI
  // value; pass it through if a caller ever sends the OpenAI literal directly.
  if (c.type === 'none') return 'none';
  return undefined;
}

function translateTools(tools: Anthropic.Tool[]): OpenAITool[] {
  return tools
    .filter((t): t is Anthropic.Tool & { name: string; input_schema: Record<string, unknown> } =>
      'name' in t && 'input_schema' in t)
    .map(t => ({
      type: 'function' as const,
      function: {
        name: t.name,
        description: t.description ?? '',
        parameters: t.input_schema,
      },
    }));
}

/**
 * Translate an Anthropic-format message history to the OpenAI chat-completions
 * shape. Exported for tests.
 *
 * `visionSupport` gates how a user IMAGE block is handled (it never was before —
 * images were silently `.filter`ed out, so a tenant on the openai/Mistral wire
 * got a confident answer to an image the model never saw):
 *  - `true` / `undefined` (unknown or custom model) → translate the image to an
 *    OpenAI `image_url` data-URI part (works for a vision-capable endpoint).
 *  - `false` (a known non-vision model, e.g. codestral, and the legacy Mistral
 *    ids the product doesn't tier-route — vision:false there is a decision) → throw a clear,
 *    actionable error instead of a silent drop or a cryptic provider 400.
 *    (Gen-3 Mistral — ministral-*-2512, mistral-large-2512 — ARE vision-capable
 *    and carry vision:true, so they take the translate path above.)
 */
export function translateMessages(
  system: unknown,
  messages: unknown[],
  opts?: { visionSupport?: boolean | undefined; modelLabel?: string | undefined },
): OpenAIMessage[] {
  const result: OpenAIMessage[] = [];

  // System prompt: Anthropic uses separate `system` field, OpenAI uses a message
  if (system) {
    if (typeof system === 'string') {
      result.push({ role: 'system', content: system });
    } else if (Array.isArray(system)) {
      // System blocks array — extract text content
      const text = system
        .filter((b: unknown): b is { type: string; text: string } =>
          typeof b === 'object' && b !== null && 'type' in b && (b as { type: string }).type === 'text' && 'text' in b)
        .map(b => b.text)
        .join('\n\n');
      if (text) result.push({ role: 'system', content: text });
    }
  }

  // Messages: translate Anthropic format to OpenAI format
  for (const msg of messages) {
    const m = msg as { role: string; content: unknown };
    if (m.role === 'user') {
      if (typeof m.content === 'string') {
        result.push({ role: 'user', content: m.content });
      } else if (Array.isArray(m.content)) {
        const blocks = m.content as Array<{ type: string; text?: string; tool_use_id?: string; content?: unknown; is_error?: boolean; source?: { media_type?: string; data?: string } }>;

        // 1. Tool results → role:'tool' messages (they answer the prior
        //    assistant's tool_calls, so they come first).
        for (const tr of blocks.filter(b => b.type === 'tool_result')) {
          let content = '';
          if (typeof tr.content === 'string') {
            content = tr.content;
          } else if (Array.isArray(tr.content)) {
            content = (tr.content as Array<{ type: string; text?: string }>)
              .filter(b => b.type === 'text')
              .map(b => b.text ?? '')
              .join('\n');
          }
          // The OpenAI wire has no is_error field on role:'tool' — an unmarked
          // error result reads as success to the model (agent.ts flags denied
          // permissions and tool exceptions with is_error:true).
          if (tr.is_error === true) {
            content = content ? `[Tool error] ${content}` : '[Tool error]';
          }
          result.push({ role: 'tool', tool_call_id: tr.tool_use_id ?? '', content });
        }

        // 2. The user's OWN text + images → a user message. Preserved even when
        //    tool_results share the turn (the old code `pop()`ed and
        //    discarded this text). Images become `image_url` parts (the old
        //    code silently dropped them).
        const parts: OpenAIContentPart[] = [];
        for (const b of blocks) {
          if (b.type === 'text') {
            parts.push({ type: 'text', text: b.text ?? '' });
          } else if (b.type === 'image') {
            if (opts?.visionSupport === false) {
              throw new Error(
                `The active model${opts.modelLabel ? ` (${opts.modelLabel})` : ''} cannot process images. `
                + `Remove the image, or switch to a vision-capable provider (e.g. Anthropic).`,
              );
            }
            const url = `data:${b.source?.media_type ?? 'image/png'};base64,${b.source?.data ?? ''}`;
            parts.push({ type: 'image_url', image_url: { url } });
          }
        }
        if (parts.length > 0) {
          const onlyText = parts.every((p) => p.type === 'text');
          const content: string | OpenAIContentPart[] = onlyText
            ? parts.map((p) => (p as { text: string }).text).join('\n')
            : parts;
          // Skip an empty-string user message — e.g. a tool_result turn whose only
          // text block is '' would otherwise emit a `content:''` user message that
          // some OpenAI-compat endpoints reject (the old code `pop()`ed it).
          if (content !== '') result.push({ role: 'user', content });
        }
      }
    } else if (m.role === 'assistant') {
      if (typeof m.content === 'string') {
        result.push({ role: 'assistant', content: m.content });
      } else if (Array.isArray(m.content)) {
        const blocks = m.content as Array<{ type: string; text?: string; id?: string; name?: string; input?: unknown }>;
        const textParts = blocks.filter(b => b.type === 'text').map(b => b.text ?? '');
        const toolCalls = blocks
          .filter(b => b.type === 'tool_use')
          .map(b => ({
            id: b.id ?? '',
            type: 'function' as const,
            function: { name: b.name ?? '', arguments: JSON.stringify(b.input ?? {}) },
          }));

        const text = textParts.join('\n');
        // Two assistant messages in a row — the reply, then the follow-up chip pair appended after
        // the run (`Agent.followUpsAfterRun`) — become one: some OpenAI-compat endpoints refuse an
        // assistant message after another. Only behind a text-only one, so no tool call moves.
        const prev = result.at(-1);
        if (prev?.role === 'assistant' && prev.tool_calls === undefined && (typeof prev.content === 'string' || prev.content === null)) {
          prev.content = [prev.content, text].filter((t) => t !== null && t !== '').join('\n') || null;
          if (toolCalls.length > 0) prev.tool_calls = toolCalls;
          continue;
        }
        result.push({
          role: 'assistant',
          content: text || null,
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        });
      }
    }
    // (Anthropic sends tool results as `role:'user'` messages with tool_result
    // blocks — handled in the user branch above, alongside the user's own text
    // and images, so nothing is dropped.)
  }

  return result;
}

// ── Response Stream Translation ─────────────────────────────────

/**
 * Coerce the OpenAI-compat `delta.content` field to a safe string for the
 * text channel. The OpenAI spec types this as `string | null`, but real
 * servers diverge:
 *
 *  - Mistral occasionally emits a stray object during the tool-call →
 *    tool-result transition (root cause of issue #37 spawn-bracket leak).
 *  - Post-2024 multimodal OpenAI shapes use `Array<{type:'text',text:string}>`.
 *
 * Returns the empty string for anything that isn't safe to forward —
 * callers should treat `''` as "no text in this chunk". Crucially, we
 * NEVER fall through to JS coercion: an object reaching `text += value`
 * downstream becomes the literal "[object Object]" baked into history,
 * which the model then "completes" with hallucinated bracket-tails.
 */
function extractDeltaText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (content === null || content === undefined) return '';
  if (Array.isArray(content)) {
    // Multimodal content parts shape. Only `text` parts contribute to the
    // text channel; image/audio parts are ignored here (the adapter has
    // no image-block emission today). Each part's `text` must itself be
    // a string — never coerce.
    let out = '';
    for (const part of content) {
      if (
        part !== null &&
        typeof part === 'object' &&
        (part as { type?: unknown }).type === 'text' &&
        typeof (part as { text?: unknown }).text === 'string'
      ) {
        out += (part as { text: string }).text;
      }
    }
    return out;
  }
  // Object/number/boolean/etc. — drop silently. The pre-fix behaviour
  // (`String(value)` via `+=` coercion) is what caused the leak.
  return '';
}

/** Whether a stream chunk carries a provider error (`{"error": …}`) instead of, or next to, choices.
 *  An empty or false `error` (`""`, `false`, `0`) on an otherwise normal chunk names no error. */
function hasErrorField(chunk: unknown): boolean {
  const err = (chunk as { error?: unknown } | undefined)?.error;
  return Boolean(err);
}

/** `finish_reason: "error"` (OpenRouter, when the upstream model fails mid-stream) ends a reply
 *  that was broken off, not one that is finished. */
const FINISH_ERROR = 'error';

async function* translateStream(
  response: Response,
): AsyncIterable<BetaRawMessageStreamEvent> {
  // Emit message_start
  yield {
    type: 'message_start',
    message: {
      id: '',
      type: 'message',
      role: 'assistant',
      content: [],
      model: '',
      stop_reason: null,
      stop_sequence: null,
      container: null,
      context_management: null,
      usage: {
        cache_creation: null,
        cache_creation_input_tokens: null,
        cache_read_input_tokens: null,
        inference_geo: null,
        input_tokens: 0,
        iterations: null,
        output_tokens: 0,
        server_tool_use: null,
        service_tier: null,
        speed: null,
      },
    },
  } as unknown as BetaRawMessageStreamEvent;

  const reader = response.body?.getReader();
  if (!reader) return;

  const decoder = new TextDecoder();
  let buffer = '';
  let blockIndex = 0;
  let activeTextBlock = false;
  // Reasoning-channel block (see the `reasoning_content` handling below).
  // Mutually exclusive with `activeTextBlock` — each owns `blockIndex` while open.
  let activeThinkingBlock = false;
  // Track tool call indices → block indices
  const toolBlockMap = new Map<number, number>();
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCachedTokens = 0;
  // Translated stop_reason, remembered when the finish_reason chunk arrives.
  // The final message_delta is emitted only AFTER the chunk iteration ends:
  // OpenAI `stream_options.include_usage` semantics (e.g. Fireworks) put the
  // terminal usage in a SEPARATE trailing chunk (`choices: []`, `usage` set)
  // AFTER the finish_reason chunk — emitting at finish_reason time reported
  // 0/0 tokens for those providers. Mistral attaches usage to the finish
  // chunk itself; both shapes are covered by deferring the emission.
  let finishStopReason: string | null = null;
  // Whether the provider sent its `[DONE]`. Some send `finish_reason: null` on every chunk and end
  // with `[DONE]` only (seen via OpenRouter); that is a complete reply. A stream with neither
  // `[DONE]` nor a `finish_reason` was cut off and gets no terminal events.
  let sawDone = false;
  // Whether the provider sent an error chunk (`{"error": …}`, e.g. vLLM before its `[DONE]`) or a
  // `finish_reason: "error"`. The reply it broke off is not complete, so a later `[DONE]` does not
  // end it as one.
  let sawError = false;

  // Close the open blocks (text, reasoning, every tool call) at the end of the reply.
  function* closeOpenBlocks(): Generator<BetaRawMessageStreamEvent> {
    if (activeTextBlock) {
      yield { type: 'content_block_stop', index: blockIndex } as BetaRawMessageStreamEvent;
      blockIndex++;
      activeTextBlock = false;
    }
    // A reasoning-only turn (model spent the whole budget thinking and
    // emitted no content) ends here with the thinking block still open.
    if (activeThinkingBlock) {
      yield { type: 'content_block_stop', index: blockIndex } as BetaRawMessageStreamEvent;
      blockIndex++;
      activeThinkingBlock = false;
    }
    for (const [, bi] of toolBlockMap) {
      yield { type: 'content_block_stop', index: bi } as BetaRawMessageStreamEvent;
    }
  }

  // OpenAI/Mistral/Ollama spec uses 'length' for max-tokens-hit; the
  // Anthropic stream-event spec uses 'max_tokens'. Without this map
  // the downstream StreamProcessor treats 'length' as an unknown
  // stop_reason and the calling Agent loop silently drops the
  // truncated turn (no continuation, no user-visible error). T2-P1.
  const translateFinish = (reason: string): string => (reason === 'tool_calls' ? 'tool_use'
    : reason === 'stop' ? 'end_turn'
    : reason === 'length' ? 'max_tokens'
    : reason);

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';

      for (const line of lines) {
        if (!line.startsWith('data: ')) continue;
        const data = line.slice(6).trim();
        if (data === '[DONE]') { sawDone = true; continue; }

        let chunk: OpenAIStreamChunk;
        try { chunk = JSON.parse(data) as OpenAIStreamChunk; } catch { continue; }
        if (hasErrorField(chunk)) sawError = true;

        // Track usage from streaming chunks
        if (chunk.usage) {
          totalInputTokens = chunk.usage.prompt_tokens ?? totalInputTokens;
          totalOutputTokens = chunk.usage.completion_tokens ?? totalOutputTokens;
          totalCachedTokens = chunk.usage.prompt_tokens_details?.cached_tokens ?? totalCachedTokens;
        }

        // Guard the array, not just the element: Mistral emits usage-only final
        // chunks with no `choices` array at all (the usage block above already
        // captured the token counts), and `chunk.choices[0]` on those throws a
        // TypeError that aborts the whole stream mid-response.
        if (!Array.isArray(chunk.choices)) continue;
        const choice = chunk.choices[0];
        if (!choice) continue;

        // Text content. The OpenAI spec types `delta.content` as
        // `string | null`, but in practice some servers (notably Mistral
        // during the tool-call → tool-result transition) occasionally emit
        // an object/array shape there. Without a string-guard we forward
        // the non-string straight into `text_delta.text`; downstream
        // `text += textDelta.text` then coerces via Object.prototype
        // .toString → "[object Object]" gets baked into the assistant
        // text block. That corrupted text re-enters history and the model
        // hallucinates runaway bracket tails (`}] }] }] }]`) trying to
        // "close" the malformed prefix it sees in its own prior turn.
        // Regression for issue #37 (Mistral spawn-bracket leak).
        // Reasoning channel. A reasoning model puts the bulk of its output
        // here and leaves `delta.content` empty until it is done — measured on
        // `accounts/fireworks/models/glm-5p2` (2026-08-02): a plain answer
        // billed 891 completion tokens and split 3242 chars of
        // `reasoning_content` against 492 chars of `content`, and a
        // tool-calling turn emitted 27 reasoning chunks with `content` empty
        // throughout. Dropping the channel cost two things: the user paid for
        // ~87% of the tokens with nothing to show, and a sub-agent's run record
        // showed 8.7k output tokens against 186 characters of result.
        //
        // An earlier version of this comment also claimed `lastEventAt` went
        // stale on the slow turns. That is WRONG and the review caught it: both
        // `lastEventAt`s are heartbeat-driven, not event-driven — the server
        // bumps its copy on a 10 s interval and the client bumps on the
        // `heartbeat` SSE event, so model silence cannot age either one. What IS
        // true is that the web UI renders no activity during the reasoning
        // phase; the CLI is unaffected either way (`showThinking` defaults off
        // and its spinner does not stop on `thinking`).
        //
        // Mapped to an Anthropic `thinking` block, which the rest of the
        // pipeline already handles: `stream.ts` turns `thinking_delta` into a
        // `thinking` event, and `agent.ts` strips thinking blocks out of the
        // message history before the next request — so nothing here can be
        // echoed back to a provider that would reject it. `translateMessages`
        // is allow-list based (text + tool_use only) and would drop it anyway.
        // `||`, not `??`: a normalising proxy that populates BOTH keys and
        // leaves `reasoning_content` as the empty string would lose the channel
        // entirely under `??` (`'' ?? x` is `''`). No provider is known to do
        // that — this is cheap insurance on a field two vendors already spell
        // differently, not a fix for an observed break.
        const reasoningPart = extractDeltaText(
          choice.delta.reasoning_content || choice.delta.reasoning,
        );
        if (reasoningPart) {
          // A thinking block cannot interleave with a text block, and reasoning
          // always precedes content on this wire. Close an open text block
          // first so the two never share an index.
          if (activeTextBlock) {
            yield { type: 'content_block_stop', index: blockIndex } as BetaRawMessageStreamEvent;
            blockIndex++;
            activeTextBlock = false;
          }
          if (!activeThinkingBlock) {
            activeThinkingBlock = true;
            yield {
              type: 'content_block_start',
              index: blockIndex,
              content_block: { type: 'thinking', thinking: '', signature: '' },
            } as unknown as BetaRawContentBlockStartEvent as BetaRawMessageStreamEvent;
          }
          yield {
            type: 'content_block_delta',
            index: blockIndex,
            delta: { type: 'thinking_delta', thinking: reasoningPart },
          } as unknown as BetaRawContentBlockDeltaEvent as BetaRawMessageStreamEvent;
        }

        const textPart = extractDeltaText(choice.delta.content);
        if (textPart) {
          // Reasoning is finished the moment real content starts.
          if (activeThinkingBlock) {
            yield { type: 'content_block_stop', index: blockIndex } as BetaRawMessageStreamEvent;
            blockIndex++;
            activeThinkingBlock = false;
          }
          if (!activeTextBlock) {
            activeTextBlock = true;
            yield {
              type: 'content_block_start',
              index: blockIndex,
              content_block: { type: 'text', text: '', citations: null },
            } as unknown as BetaRawContentBlockStartEvent as BetaRawMessageStreamEvent;
          }
          yield {
            type: 'content_block_delta',
            index: blockIndex,
            delta: { type: 'text_delta', text: textPart },
          } as unknown as BetaRawContentBlockDeltaEvent as BetaRawMessageStreamEvent;
        }

        // Tool calls
        if (choice.delta.tool_calls) {
          for (const tc of choice.delta.tool_calls) {
            if (!toolBlockMap.has(tc.index)) {
              // Close text block if active
              if (activeTextBlock) {
                yield { type: 'content_block_stop', index: blockIndex } as BetaRawMessageStreamEvent;
                blockIndex++;
                activeTextBlock = false;
              }
              // Same for the reasoning block: on this wire a tool call is the
              // common terminator of the reasoning phase (`delta.content` stays
              // empty for the whole turn), so without this the thinking block
              // would still be open and share `blockIndex` with the tool_use.
              if (activeThinkingBlock) {
                yield { type: 'content_block_stop', index: blockIndex } as BetaRawMessageStreamEvent;
                blockIndex++;
                activeThinkingBlock = false;
              }
              // Start new tool_use block
              toolBlockMap.set(tc.index, blockIndex);
              yield {
                type: 'content_block_start',
                index: blockIndex,
                content_block: {
                  type: 'tool_use',
                  // A missing or empty provider id gets a random one: the block
                  // index restarts every turn, so `tool_<index>` repeated within
                  // a thread, and a recorded call row joins its block by id.
                  id: tc.id || newToolUseId(),
                  name: tc.function?.name ?? '',
                  input: {},
                },
              } as unknown as BetaRawContentBlockStartEvent as BetaRawMessageStreamEvent;
              // Reserve this index for THIS tool — subsequent parallel
              // tool_calls in the same turn must claim the next slot, or
              // StreamProcessor.rawInputs (keyed by index) concatenates
              // their JSON deltas onto this block → JSON.parse throws.
              blockIndex++;
            }

            // Stream tool arguments as input_json_delta
            if (tc.function?.arguments) {
              const bi = toolBlockMap.get(tc.index) ?? blockIndex;
              yield {
                type: 'content_block_delta',
                index: bi,
                delta: { type: 'input_json_delta', partial_json: tc.function.arguments },
              } as unknown as BetaRawContentBlockDeltaEvent as BetaRawMessageStreamEvent;
            }
          }
        }

        // Finish
        if (choice.finish_reason === FINISH_ERROR) {
          sawError = true;
        } else if (choice.finish_reason) {
          yield* closeOpenBlocks();
          finishStopReason = translateFinish(choice.finish_reason);
        }
      }
    }

    // A final `data:` frame with no trailing newline stays in `buffer` after
    // the read loop — for providers that end the stream right after the
    // trailing usage frame, that IS the usage. Flush it through the same
    // usage parse, and read its `finish_reason` (or a final `[DONE]`) so the reply is not taken
    // for a cut-off one (its content deltas are not recovered).
    const tail = (buffer + decoder.decode()).trim();
    if (tail.startsWith('data: ')) {
      const data = tail.slice(6).trim();
      if (data === '[DONE]') {
        sawDone = true;
      } else {
        let chunk: OpenAIStreamChunk | undefined;
        try { chunk = JSON.parse(data) as OpenAIStreamChunk; } catch { /* torn frame — keep accumulated totals */ }
        if (hasErrorField(chunk)) sawError = true;
        if (chunk?.usage) {
          totalInputTokens = chunk.usage.prompt_tokens ?? totalInputTokens;
          totalOutputTokens = chunk.usage.completion_tokens ?? totalOutputTokens;
          totalCachedTokens = chunk.usage.prompt_tokens_details?.cached_tokens ?? totalCachedTokens;
        }
        const tailFinish = Array.isArray(chunk?.choices) ? chunk.choices[0]?.finish_reason : undefined;
        // A tail `finish_reason: "error"` ends nothing: no terminal events follow, so the reply is incomplete.
        if (tailFinish && tailFinish !== FINISH_ERROR && finishStopReason === null) {
          yield* closeOpenBlocks();
          finishStopReason = translateFinish(tailFinish);
        }
      }
    }

    // `[DONE]` without any `finish_reason`: a complete reply whose provider never names a stop
    // reason. It ended on a tool call if one was opened, else as a turn. Not after an error chunk:
    // that reply was broken off, and gets no terminal events.
    if (finishStopReason === null && sawDone && !sawError) {
      yield* closeOpenBlocks();
      finishStopReason = toolBlockMap.size > 0 ? 'tool_use' : 'end_turn';
    }

    // Terminal events, deferred until all chunks (incl. a trailing usage-only
    // chunk) are consumed so the token totals are complete. Ordering stays
    // content_block_stop (at finish_reason time above) → message_delta →
    // message_stop.
    if (finishStopReason !== null) {
      yield {
        type: 'message_delta',
        delta: { stop_reason: finishStopReason, stop_sequence: null },
        usage: {
          // Anthropic semantics: input_tokens excludes cached.
          // Mistral SSE returns prompt_tokens including cached → subtract.
          input_tokens: Math.max(0, totalInputTokens - totalCachedTokens),
          output_tokens: totalOutputTokens,
          cache_creation_input_tokens: null,
          cache_read_input_tokens: totalCachedTokens || null,
        },
      } as unknown as BetaRawMessageDeltaEvent as BetaRawMessageStreamEvent;

      yield { type: 'message_stop' } as BetaRawMessageStreamEvent;
    }
  } finally {
    reader.releaseLock();
  }
}

// ── Adapter Class ───────────────────────────────────────────────

/** Static API key or a function that returns a fresh token (e.g. OAuth refresh). */
export type ApiKeyProvider = string | (() => Promise<string>);

/** Default idle timeout for an OpenAI-compatible request (ms): abort when no bytes arrive for
 *  this long — covers both a dead-before-headers connection and a mid-stream stall. A long
 *  generation is unaffected (the timer re-arms per chunk). Env override:
 *  `LYNOX_OPENAI_REQUEST_TIMEOUT_MS`. */
/**
 * Above this `max_tokens`, a model declaring `defaultReasoningEffort` keeps its
 * own thinking depth. The value is the LARGEST budget any fast-tier utility
 * caller passes today, enumerated from source on 2026-08-18 — 64 (thread title)
 * · 256 (retrieval HyDE) · 512 (follow-up pills, entity extraction, search
 * rerank) · 1024 (memory extraction) — not a round number picked for feel.
 * Since 2026-10-11 the follow-up pills pass 960 (`FOLLOW_UP_FALLBACK_MAX_TOKENS`,
 * derived from the chip limits), still within this bound.
 *
 * It is a bound, not a threshold to tune: the point is to separate "a
 * single-shot utility call that cannot afford to think" from "a sub-agent run
 * at `getDefaultMaxTokens`", and those differ by more than an order of
 * magnitude. A new utility caller budgeting above it would silently opt out —
 * which is why the empty-response class deserves its own detector rather than
 * this constant carrying the whole defence.
 */
export const REASONING_SUPPRESSION_MAX_TOKENS = 1024;

export const DEFAULT_OPENAI_REQUEST_TIMEOUT_MS = 180_000;

function resolveOpenAIRequestTimeoutMs(): number {
  const raw = process.env['LYNOX_OPENAI_REQUEST_TIMEOUT_MS'];
  const n = raw ? Number(raw) : NaN;
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_OPENAI_REQUEST_TIMEOUT_MS;
}

/** The per-instance Fireworks cache isolation key: a hash of the cache-key salt under its own label. */
export function fireworksCacheIsolationKey(): string {
  return createHash('sha256').update(`fireworks-cache-isolation:${getCacheKeySalt()}`).digest('hex').slice(0, 32);
}

/** The most same-origin redirects one request to the endpoint follows. */
const MAX_ENDPOINT_REDIRECTS = 5;

/**
 * POSTs to the configured endpoint and follows a redirect in lynox's own code, never the
 * runtime's: only a 307 or 308 to the same origin is followed, with the same key and body. A
 * redirect to another origin is refused, so neither the key nor the conversation goes there,
 * whatever the runtime would do with the header; any other redirect is refused too, since a
 * POST turned into a GET cannot be a completion.
 */
export function postFollowingSameOrigin(url: string, init: RequestInit): Promise<Response> {
  return fetchFollowingSameOrigin(url, init, (status, why, cause) => {
    const refusal = redirectRefusal(status, why);
    if (cause !== undefined) refusal.cause = cause;
    throw refusal;
  });
}

/**
 * What a caller of `fetchFollowingSameOrigin` does with a refused redirect: throw, or answer
 * with a response of its own. `status` is null where a followed hop's request failed; `cause`
 * is then the runtime's error.
 */
export type RedirectRefusal = (status: number | null, why: string, cause?: unknown) => Response;

/**
 * The redirect rule of `postFollowingSameOrigin`, with the refusal left to the caller: only a
 * 307 or 308 to the same origin is followed, with the same headers and body, at most
 * `MAX_ENDPOINT_REDIRECTS` times; a redirect to another origin is never requested.
 */
export async function fetchFollowingSameOrigin(url: string, init: RequestInit, refuse: RedirectRefusal): Promise<Response> {
  let current = url;
  for (let hop = 0; ; hop++) {
    let response: Response;
    try {
      response = await fetch(current, { ...init, redirect: 'manual' });
    } catch (err) {
      // The first request's own failure (refused, timed out, aborted) keeps its text; a hop's
      // failure is about a URL the endpoint chose, so it is reported in lynox's words.
      if (hop === 0 || init.signal?.aborted) throw err;
      // The runtime's error stays as the cause, not in the message: the retry still reads a
      // dropped connection there as transient, and a reduced sink never reads the cause.
      return refuse(null, 'the redirect target could not be requested', err);
    }
    if (response.status < 300 || response.status > 399) return response;
    await response.body?.cancel().catch(() => undefined);
    const next = resolveLocation(response.headers.get('location'), current);
    if (next === null) return refuse(response.status, 'a redirect without a usable location');
    if (isCrossOriginHop(current, next)) {
      return refuse(response.status, 'the endpoint redirected to another host, port or scheme; lynox did not follow it, so neither the key nor the conversation was sent there. If the endpoint moved, set its new address as the base URL');
    }
    if (response.status !== 307 && response.status !== 308) {
      return refuse(response.status, 'the endpoint answered with a redirect lynox does not follow for a completion');
    }
    if (hop >= MAX_ENDPOINT_REDIRECTS) return refuse(response.status, 'too many redirects');
    current = next;
  }
}

/** A redirect's target as an absolute URL, or null where there is none or it does not parse. */
function resolveLocation(location: string | null, base: string): string | null {
  if (location === null) return null;
  try {
    return new URL(location, base).toString();
  } catch {
    return null;
  }
}

/** A refused redirect, in fixed words that also reach a reduced sink. */
function redirectRefusal(status: number | null, why: string): FixedTextError {
  const text = `OpenAI-compatible API error${status === null ? '' : ` ${status}`}: ${why}`;
  return new FixedTextError(text, text);
}

export class OpenAIAdapter {
  private baseURL: string;
  private apiKeyProvider: ApiKeyProvider;
  private modelId: string;
  // Precomputed once at construction — Mistral is the only OpenAI-compat
  // endpoint we forward `prompt_cache_key` to. Hostname-gate is case-
  // insensitive (DNS is); exact-match prevents subdomain attacks like
  // `api.eu.mistral.ai.evil.com` which would otherwise pass a `.endsWith` check.
  private readonly _isMistralHost: boolean;
  // Fireworks gets its documented `prompt_cache_isolation_key`, derived per
  // instance (see `fireworksCacheIsolationKey`). Same exact-match hostname gate
  // as above.
  private readonly _isFireworksHost: boolean;

  constructor(opts: { baseURL: string; apiKey: ApiKeyProvider; modelId: string }) {
    // A stored URL on Mistral's global endpoint goes to the EU regional one, the only one
    // Mistral commits to an inference location for (EU/EFTA).
    this.baseURL = toMistralEuBase(opts.baseURL).replace(/\/+$/, '');
    this.apiKeyProvider = opts.apiKey;
    this.modelId = opts.modelId;
    let host = '';
    try { host = new URL(this.baseURL).hostname.toLowerCase(); } catch { /* malformed baseURL → gates stay closed */ }
    this._isMistralHost = host === MISTRAL_EU_HOST;
    this._isFireworksHost = host === 'api.fireworks.ai';
  }

  private async resolveApiKey(): Promise<string> {
    return typeof this.apiKeyProvider === 'function'
      ? await this.apiKeyProvider()
      : this.apiKeyProvider;
  }

  /**
   * Matches the interface used by Agent: `client.beta.messages.stream(params, options)`.
   * Returns a stream object that is both AsyncIterable AND provides `.finalMessage()`
   * for code paths like memory extraction that await the complete message.
   */
  beta = {
    messages: {
      stream: (
        params: {
          model: string;
          max_tokens: number;
          system?: unknown;
          messages: unknown[];
          tools?: Anthropic.Tool[];
          [key: string]: unknown;
        },
        options?: { signal?: AbortSignal | undefined },
      ): AsyncIterable<BetaRawMessageStreamEvent> & { finalMessage: () => Promise<{ content: Array<{ type: string; text?: string; name?: string; input?: unknown; id?: string }>; stop_reason: string; usage: { input_tokens: number; output_tokens: number; cache_read_input_tokens: number | null } }> } => {
        const iterable = this._stream(params, options);
        return {
          [Symbol.asyncIterator]: iterable[Symbol.asyncIterator].bind(iterable),
          finalMessage: async () => {
            // Iterate through the stream and assemble the final message
            const content: Array<{ type: string; text?: string; name?: string; input?: unknown; id?: string }> = [];
            const rawInputs = new Map<number, string>();
            let stopReason = 'end_turn';
            let sawTerminal = false;
            let inputTokens = 0;
            let outputTokens = 0;
            let cacheReadTokens: number | null = null;

            for await (const event of iterable) {
              if (event.type === 'content_block_start') {
                const block = (event as { content_block: { type: string; text?: string; name?: string; id?: string } }).content_block;
                content.push({ ...block });
                if (block.type === 'tool_use') {
                  rawInputs.set((event as { index: number }).index, '');
                }
              } else if (event.type === 'content_block_delta') {
                const delta = (event as { delta: { type: string; text?: string; partial_json?: string } }).delta;
                const idx = (event as { index: number }).index;
                const block = content[idx];
                if (!block) continue;
                if (delta.type === 'text_delta' && delta.text) {
                  block.text = (block.text ?? '') + delta.text;
                } else if (delta.type === 'input_json_delta' && delta.partial_json) {
                  rawInputs.set(idx, (rawInputs.get(idx) ?? '') + delta.partial_json);
                }
              } else if (event.type === 'content_block_stop') {
                const idx = (event as { index: number }).index;
                const block = content[idx];
                if (block?.type === 'tool_use') {
                  const json = rawInputs.get(idx) ?? '{}';
                  try { block.input = JSON.parse(json); } catch { block.input = {}; }
                }
              } else if (event.type === 'message_delta') {
                sawTerminal = true;
                const e = event as { delta: { stop_reason?: string }; usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number | null } };
                if (e.delta.stop_reason) stopReason = e.delta.stop_reason;
                if (e.usage?.input_tokens) inputTokens = e.usage.input_tokens;
                if (e.usage?.output_tokens) outputTokens = e.usage.output_tokens;
                if (e.usage?.cache_read_input_tokens !== undefined && e.usage.cache_read_input_tokens !== null) {
                  cacheReadTokens = e.usage.cache_read_input_tokens;
                }
              }
            }

            // `message_delta` is emitted only once the reply ended — a finish_reason other than
            // `"error"`, or `[DONE]` with no error before it — and it carries the token totals (0/0 when the
            // provider sent no usage). A stream that ends without one is a TRUNCATED response — but it
            // assembles into a message that looks entirely ordinary: partial content,
            // `stop_reason: 'end_turn'`, and usage 0/0. `process-capture.ts` then debits zero
            // for a real call and records it as a success. Throwing is the right way to be
            // wrong here: a caller that retries costs one request, a caller that believes a
            // truncated answer costs a wrong result and an unbilled call.
            if (!sawTerminal) {
              throw new Error('upstream stream ended before its reply was finished — response is incomplete');
            }
            return { content, stop_reason: stopReason, usage: { input_tokens: inputTokens, output_tokens: outputTokens, cache_read_input_tokens: cacheReadTokens } };
          },
        };
      },
      /**
       * The non-streaming call, which this adapter did not have.
       *
       * Three callers use it — `llm-helper.ts` (`save_workflow` extraction),
       * `process-capture.ts`, and the inbox classifier — all through the `Anthropic` cast in
       * `createLLMClient`, so the compiler was satisfied and every one of them threw
       * `client.beta.messages.create is not a function` at RUNTIME on any tenant whose
       * `wireClient` is `openai` — that is, every Mistral and OpenAI customer. `save_workflow`
       * answered them with its error text of that time, "… call save_workflow again to retry",
       * a retry prompt for an error that recurs deterministically.
       *
       * It is the same request either way; only the delivery differs. Collecting the stream
       * gives back the fields the three callers actually read — `content`, `stop_reason`,
       * `usage` — which is why this belongs in the adapter and not in three call sites. It is
       * NOT a full `Anthropic.Message`: `id`, `role`, `model` and `type` are absent, and the
       * `as unknown as Anthropic` cast at the construction site means nothing enforces that.
       * A caller reaching for one of those gets `undefined`, not a compile error.
       */
      create: (
        params: {
          model: string;
          max_tokens: number;
          system?: unknown;
          messages: unknown[];
          tools?: Anthropic.Tool[];
          [key: string]: unknown;
        },
        options?: { signal?: AbortSignal | undefined },
      ) => this.beta.messages.stream(params, options).finalMessage(),
    },
  };

  /**
   * The un-prefixed surface. `client.messages.create(...)` is a distinct property from
   * `client.beta.messages.create(...)`, and callers use both — so an adapter carrying only
   * the `beta` path still failed for half of them. Delegates rather than duplicating.
   */
  messages = {
    create: (
      params: {
        model: string;
        max_tokens: number;
        system?: unknown;
        messages: unknown[];
        tools?: Anthropic.Tool[];
        [key: string]: unknown;
      },
      options?: { signal?: AbortSignal | undefined },
    ) => this.beta.messages.create(params, options),
  };

  private _stream(
    params: {
      model: string;
      max_tokens: number;
      system?: unknown;
      messages: unknown[];
      tools?: Anthropic.Tool[];
      [key: string]: unknown;
    },
    options?: { signal?: AbortSignal | undefined },
  ): AsyncIterable<BetaRawMessageStreamEvent> {
    const self = this;

    return {
      [Symbol.asyncIterator]() {
        let generator: AsyncGenerator<BetaRawMessageStreamEvent> | null = null;

        return {
          async next() {
            if (!generator) {
              generator = self._doStream(params, options);
            }
            return generator.next();
          },
          async return() {
            if (generator) await generator.return(undefined);
            return { done: true as const, value: undefined };
          },
          async throw(err: unknown) {
            if (generator) return generator.throw(err);
            throw err;
          },
        };
      },
    };
  }

  private async *_doStream(
    params: {
      model: string;
      max_tokens: number;
      system?: unknown;
      messages: unknown[];
      tools?: Anthropic.Tool[];
      [key: string]: unknown;
    },
    options?: { signal?: AbortSignal | undefined },
  ): AsyncGenerator<BetaRawMessageStreamEvent> {
    // Honour caller-provided model id when it's a real downstream id (e.g.
    // 'mistral-large-2512' from the registered tier-map). Reject Anthropic
    // tier aliases that leak through when no tier-map is registered — those
    // get rejected by Mistral/OpenAI endpoints. Empty/undefined → fall back
    // to the adapter's constructor modelId (legacy single-model behaviour).
    const requestedModel = typeof params.model === 'string' ? params.model : '';
    const looksAnthropic = requestedModel.startsWith('claude-');
    const model = requestedModel && !looksAnthropic ? requestedModel : this.modelId;

    // Gate image handling on the resolved model's vision capability:
    // a known non-vision model (codestral / nemo / legacy Mistral) → a clear error
    // instead of a silent image drop; a vision-capable (gen-3 Mistral) or
    // unknown/custom model → translate it.
    const visionSupport = modelCapability(model)?.features?.vision;
    const openaiMessages = translateMessages(params.system, params.messages, { visionSupport, modelLabel: model });
    const openaiTools = params.tools ? translateTools(params.tools) : undefined;

    const body: Record<string, unknown> = {
      model,
      messages: openaiMessages,
      max_tokens: params.max_tokens,
      stream: true,
      stream_options: { include_usage: true },
      temperature: 0,
    };
    if (openaiTools?.length) {
      body.tools = openaiTools;
      // T2-P2: honour caller-provided tool_choice. Anthropic shapes
      // ({type:'auto'|'any'|'tool'}) → OpenAI shapes ('auto'|'required'|object).
      // Default to 'auto' when unset or malformed.
      const translated = translateToolChoice(params['tool_choice']);
      body.tool_choice = translated ?? 'auto';
    }

    // `reasoning_effort` — Anthropic-shape `output_config.effort` translated onto the
    // openai wire, DOUBLE-gated: the registry must flag the model (`features.
    // reasoningEffort`, opt-in per model — absent everywhere until a replay
    // measurement justifies a flip) AND the caller must have sent an effort.
    //
    // How effort actually reaches this wire (verified against agent.ts/session.ts):
    // the Agent CONSTRUCTOR zeroes `this.effort` for openai-wire providers, so a
    // default run sends no `output_config` here at all. But `setEffort` is not
    // zeroed — a per-run override, and the post-run RESTORE to the session default
    // (`'medium'`), do reach this adapter. Ungated, a flagged model would therefore
    // silently start receiving `medium` after the first overridden run; the flag
    // gate keeps that from happening until a flip is a measured decision, and the
    // model stays self-adaptive (today's behaviour) everywhere else.
    // 'max'/'xhigh' (Anthropic-only tiers) clamp to 'high', the wire's ceiling.
    const cap = modelCapability(model);
    if (cap?.features?.reasoningEffort === true) {
      const oc = params['output_config'];
      const effortRaw = typeof oc === 'object' && oc !== null && 'effort' in oc
        ? (oc as { effort?: unknown }).effort : undefined;
      const mapped = effortRaw === 'max' || effortRaw === 'xhigh' ? 'high' : effortRaw;
      if (mapped === 'low' || mapped === 'medium' || mapped === 'high') {
        body['reasoning_effort'] = mapped;
      }
    }

    // A model whose thinking floor exceeds the output budget of the call
    // returns an EMPTY string with HTTP 200 (`finish_reason: 'length'`, the
    // whole budget spent on reasoning tokens). Measured on
    // `deepseek-v4-flash-0731` 2026-08-18: 4 of 6 fast-tier callers came back
    // empty at their real `max_tokens`; with `'none'` all six answer, in about
    // half the tokens and half the latency.
    //
    // Two deliberate narrowings, both from the review of the first draft:
    //
    // 1. It WINS over the ladder above rather than yielding to it. `features`
    //    is a SHARED object — six Fireworks models point at the same
    //    `FIREWORKS_TEXT_FEATURES` reference — so flagging any ONE of them for
    //    the ladder also flags this model, and the agent's post-run effort
    //    restore (`agent.ts`, `output_config.effort`) would then put `medium`
    //    on the wire. `'low'` was measured NOT to suppress the floor, so a
    //    ladder value reaching this model reinstates the empty-response bug.
    //    Yielding would make the fix depend on an unrelated model's flag.
    //
    // 2. It applies only BELOW a budget bound. The suppression exists for calls
    //    too tight to afford thinking; a `spawn_agent` on the fast tier runs at
    //    `getDefaultMaxTokens` (16k), where the floor fits and the reasoning is
    //    presumably why the model benched well there. The bound is the largest
    //    budget any fast-tier utility caller passes today (memory extraction,
    //    1024) — enumerated from source, not chosen: 64 · 256 · 512 · 512 ·
    //    512 · 1024. A call above it keeps the model self-adaptive.
    const declaredEffort = cap?.defaultReasoningEffort;
    if (declaredEffort !== undefined) {
      const maxTokens = params['max_tokens'];
      if (typeof maxTokens === 'number' && maxTokens <= REASONING_SUPPRESSION_MAX_TOKENS) {
        body['reasoning_effort'] = declaredEffort;
      }
    }

    // A model the provider will not let us stop thinking, called below the bound
    // where thinking does not fit, REFUSES rather than returns the empty string it
    // would otherwise produce — HTTP 200, `finish_reason: 'length'`, no content and
    // no error anywhere. The throw changes the failure MODE from "succeeded with
    // nothing" to "failed". That is the honest claim; it does not by itself make the
    // failure visible: four of the six callers below the bound swallow it in a bare
    // `catch` (session, entity-extractor, entity-extractor-v2, retrieval-engine) and
    // would observe exactly what they observe today, namely nothing. Two do better
    // (search-reranker records `llm-error`, memory publishes a status). Making those
    // four report is a separate piece; what this buys is that the condition stops being
    // indistinguishable from success AT THE WIRE.
    //
    // The bound is the MODEL'S, not one shared number: `emptyAtOrBelow` is the largest
    // budget at which that model was measured silent on a hard prompt (glm-5p3 1024,
    // gpt-oss-120b 256). A shared bound would refuse gpt-oss calls that work at 512 and
    // 1024, and an earlier draft of this guard did exactly that.
    //
    // Not unreachable: `glm-5p3` sits in a MAIN slot no small caller touches, but a
    // tier set saved while `gpt-oss-120b` was still served and offered in the per-tier
    // picker can still name it, and a user who picked it for the fast tier reaches `session.ts` (64) and `retrieval-engine.ts`
    // (256) — both inside its silent region, and four of the six callers swallow the
    // result in a bare `catch`. So this refuses a path that is open today, and it also
    // keeps the enumerated six safe against a seventh caller added later.
    //
    // Not a budget bump and not a tier fallback: either would serve the call at a
    // size or on a model nobody chose, which is how a cost or a quality change
    // arrives without a decision.
    const silentBelow = cap?.thinkingOnly?.emptyAtOrBelow;
    if (silentBelow !== undefined) {
      const maxTokens = params['max_tokens'];
      if (typeof maxTokens === 'number' && maxTokens <= silentBelow) {
        throw new Error(
          `${cap?.id ?? 'this model'} cannot think within ${String(maxTokens)} output tokens and the provider `
          + `refuses to disable its thinking, so this call may return an empty string with `
          + `HTTP 200. Raise max_tokens above ${String(silentBelow)} or route this call to a `
          + `tier whose model declares defaultReasoningEffort.`,
        );
      }
    }

    // Mistral-native prompt cache: forward prompt_cache_key when caller sets
    // it AND outgoing endpoint is api.eu.mistral.ai. Hostname-gate keeps the
    // Mistral-shaped key from leaking into other OpenAI-compat endpoints
    // (future PRD-OPENAI-NATIVE native cells, etc.). Salt-prefix ensures
    // cross-tenant safety on shared MISTRAL_MANAGED_API_KEY.
    //
    // Length cap + charset gate: prevent runaway keys (Mistral validator
    // rejects unknown shapes and surfaces them in error logs unredacted)
    // and avoid bytes that could break JSON/url-encoded paths anywhere
    // downstream. ASCII alnum + `_-:` is the conservative intersection of
    // what Mistral docs allow and what's safe across log pipelines.
    if (this._isMistralHost && typeof params['prompt_cache_key'] === 'string') {
      const rawKey = params['prompt_cache_key'];
      if (rawKey.length > 0 && rawKey.length <= 128 && /^[A-Za-z0-9_:-]+$/.test(rawKey)) {
        body['prompt_cache_key'] = `${getCacheKeySalt()}:${rawKey}`;
      }
    }

    // Fireworks cache isolation: on every request to api.fireworks.ai, whatever the
    // caller set. The key is derived from the instance's cache-key salt (random,
    // persisted per data dir) under its own label, so it is stable per instance and
    // differs between instances. The body is built here, so no caller sets or
    // overrides the field.
    if (this._isFireworksHost) {
      body['prompt_cache_isolation_key'] = fireworksCacheIsolationKey();
    }

    const apiKey = await this.resolveApiKey();

    // Idle-timeout watchdog. The openai-wire `fetch` has NO implicit request timeout (unlike the
    // Anthropic SDK), and only the caller's optional signal was wired — so a silently-dropped
    // socket that neither resolves nor rejects hangs the agent loop indefinitely (observed
    // 2026-07-16: a Mistral request stuck 20+ min with zero open TCP). Abort if NO bytes (response
    // headers OR a stream chunk) arrive for the idle window; a long generation stays fine because
    // the timer re-arms on every chunk. The caller's signal is composed in, so an external abort
    // (stop button) still propagates.
    const idleMs = resolveOpenAIRequestTimeoutMs();
    const ac = new AbortController();
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let idleAborted = false;
    const armIdle = (): void => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => { idleAborted = true; ac.abort(); }, idleMs);
    };
    const caller = options?.signal;
    // Named so it can be removed in the finally. `caller` is the reused per-RUN signal, so an
    // anonymous {once:true} listener that never fires (the normal-completion path) accumulates
    // one per _doStream call → MaxListenersExceededWarning past ~10 LLM calls in a turn.
    const onCallerAbort = (): void => { ac.abort(caller?.reason); };
    if (caller) {
      if (caller.aborted) ac.abort(caller.reason);
      else caller.addEventListener('abort', onCallerAbort, { once: true });
    }

    try {
      armIdle();
      const response = await postFollowingSameOrigin(`${this.baseURL}/chat/completions`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: ac.signal,
      });

      if (!response.ok) {
        const errText = await response.text();
        throw new Error(`OpenAI-compatible API error ${response.status}: ${errText}`);
      }

      for await (const event of translateStream(response)) {
        armIdle(); // a chunk arrived — reset the idle window
        yield event;
      }
    } catch (err) {
      if (idleAborted) throw new Error(`OpenAI-compatible request timed out (no data for ${idleMs}ms)`);
      throw err;
    } finally {
      if (idleTimer) clearTimeout(idleTimer);
      caller?.removeEventListener('abort', onCallerAbort);
    }
  }
}
