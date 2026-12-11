// === Inbox classifier — main entry ===
//
// Single-mail classification: build prompt, call Haiku, parse + validate,
// return a verdict. All policy (fail-closed, low-confidence routing,
// reason-length cap) lives in `schema.ts`; this file is the orchestrator.
//
// The LLM call itself is injected so tests can run without network and so
// the queue can wrap it with a per-job AbortController + timeout.

import { buildClassifierPrompt, type ClassifierPromptInput, type ClassifierProvider } from './prompt.js';
import { parseClassifierResponse, type ClassifierVerdict, type FailReason } from './schema.js';
import { FORWARDED_REASON_DE, isForwardedByPerson } from './forwarded.js';
import type { InboxRuleMatcherKind, InboxRuleWithheldReason } from '../../../types/index.js';

/**
 * Identifier persisted in `inbox_items.classifier_version`. Bumping this
 * value enables selective re-classification when the prompt or model change.
 * Keep the format `<provider>-<model>-YYYY-MM` so the v7 column stays sortable.
 */
export const CLASSIFIER_VERSION = 'haiku-2026-05';

/**
 * Caller-provided LLM invoker. Returns the model's raw text reply.
 * The default wiring builds a Haiku/Mistral caller via
 * `wrapAnthropicAsLLMCaller` / `createMistralEuLLMCaller`; tests pass a stub.
 */
export type LLMCaller = (args: {
  system: string;
  user: string;
  signal?: AbortSignal | undefined;
}) => Promise<string>;

export interface ClassifyOptions {
  /** Abort signal — wired to the queue's per-job timeout in production. */
  signal?: AbortSignal | undefined;
  /** Override the default classifier version (mainly for tests). */
  classifierVersion?: string | undefined;
  /**
   * Which provider's tuned system prompt to use. Bootstrap binds this
   * at runtime based on `llmRegion` (EU=mistral, US=anthropic). Default
   * `'mistral'` — keeps existing test fixtures stable.
   */
  provider?: ClassifierProvider | undefined;
}

export interface ClassifyResult extends ClassifierVerdict {
  classifierVersion: string;
  /** True when the body was sliced for size — surfaced for telemetry. */
  bodyTruncated: boolean;
  /**
   * Set when a description rule named the mail (`rule-check.ts`), or a rule on a sender or list-id
   * whose sender the receiving server did not confirm (`matcherKind` says which). `withheld`: why the rule was not
   * applied (it would have filed the mail as handled, but the mail is sensitive, a person forwarded
   * it, or the classifier did not confirm it), so the mail is shown instead and the item does not
   * count as filed by the rule; `false` when it was applied.
   */
  rule?: { id: string; name: string | undefined; action: string; matcherKind: InboxRuleMatcherKind; withheld: false | InboxRuleWithheldReason } | undefined;
  /** When the classifier overruled a description rule: its own fail reason (null = clean verdict). */
  classifierFailReason?: FailReason | null | undefined;
}

/**
 * Classify a single mail. Pure orchestration around prompt build →
 * LLM call → response parse. Never throws on classifier-side errors;
 * those return a fail-closed `requires_user` verdict. Network / SDK errors
 * propagate so the queue can decide between retry and dead-letter.
 */
export async function classifyMail(
  input: ClassifierPromptInput,
  llm: LLMCaller,
  opts: ClassifyOptions = {},
): Promise<ClassifyResult> {
  const built = buildClassifierPrompt(input, opts.provider);
  const raw = await llm({
    system: built.system,
    user: built.user,
    signal: opts.signal,
  });
  const parsed = parseClassifierResponse(raw);
  // After the model: a mail that matches the forward patterns from a person's address is
  // not left in auto_handled (`forwarded.ts` names what it does not match).
  const verdict: ClassifierVerdict = parsed.bucket === 'auto_handled' && isForwardedByPerson(input)
    ? { ...parsed, bucket: 'requires_user', reasonDe: FORWARDED_REASON_DE, failReason: 'forwarded_by_person' }
    : parsed;
  return {
    ...verdict,
    classifierVersion: opts.classifierVersion ?? CLASSIFIER_VERSION,
    bodyTruncated: built.sanitized.truncated,
  };
}

export type { ClassifierPromptInput, ClassifierProvider } from './prompt.js';
export type { ClassifierVerdict, FailReason } from './schema.js';
export { REQUIRES_USER_THRESHOLD, MAX_REASON_LEN } from './schema.js';
