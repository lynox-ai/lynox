/**
 * `keyword_lookup`: sends one keyword list the owner approved to DataForSEO and gives the model the
 * numbers that came back, and nothing else.
 *
 * The model names a card and nothing more. Everything that goes out is built by the engine from the
 * card as the owner decided it (`keyword-cards.ts`): its catalog forms, endpoint, location and
 * language, to a host that is a constant (`DATAFORSEO_HOST`), with the key of the API profile on
 * that host attached the way `http_request` attaches it. No field of the request comes from the
 * model: no URL, path, query, header, callback, target or free text. A redirect is refused, not
 * followed. The card is used once, by compare-and-set, and only while the owner is watching the run
 * from the card's own chat; a spawned agent, a workflow step or a task has no chat of the card and
 * is refused.
 *
 * What comes back is numbers per decided form (`keyword-lookup.ts`); every string of the response is
 * dropped. The result is still wrapped as data from outside: it is what a third party answered.
 */
import { DATAFORSEO_HOST } from '../../core/dataforseo-endpoints.js';
import { wrapUntrustedData } from '../../core/data-boundary.js';
import type { KeywordCardRefusal, KeywordCardStore } from '../../core/keyword-cards.js';
import { parseKeywordLookupResponse, planKeywordLookup, type KeywordNumbers } from '../../core/keyword-lookup.js';
import { currentCallContainedBeyondOwn, currentCallSignal, noteHeldByContainment, TOOL_CALL_TIMEOUT_MS } from '../../core/call-connection.js';
import { containedCallRefusal, type ContainedConnection } from '../../core/containment.js';
import { ToolSoftFailure } from '../../core/tool-soft-failure.js';
import { assertHostPolicy, fetchPinned } from '../../core/network-guard.js';
import { hostPolicyOf, type ToolContext } from '../../core/tool-context.js';
import type { IAgent, ToolEntry } from '../../types/index.js';
import { attachToolCredential, readBodyLimited } from './http.js';

export const KEYWORD_LOOKUP_TOOL = 'keyword_lookup';

/** Largest response body read per request. */
export const KEYWORD_LOOKUP_MAX_BYTES = 4 * 1024 * 1024;
/** Time one request may take. */
export const KEYWORD_LOOKUP_TIMEOUT_MS = 60_000;
/** Time all requests of one list may take together: well inside the agent's wait for the call, so
 *  the numbers already paid for come back instead of being dropped with a call the agent gave up. */
export const KEYWORD_LOOKUP_DEADLINE_MS = TOOL_CALL_TIMEOUT_MS - 3 * KEYWORD_LOOKUP_TIMEOUT_MS;

interface KeywordLookupInput {
  card_id?: unknown;
}

export interface KeywordLookupDeps {
  readonly cards: () => KeywordCardStore | null;
  /** The send; `fetchPinned` (no redirect followed). Replaceable in tests only. */
  readonly fetch?: typeof fetchPinned;
  /** The credential attach; `attachToolCredential`. Replaceable in tests only. */
  readonly attach?: typeof attachToolCredential;
  /** The stop of this one call; `currentCallSignal`. Replaceable in tests only. */
  readonly callSignal?: () => AbortSignal | undefined;
}

export const REFUSALS: Readonly<Record<KeywordCardRefusal, string>> = {
  not_found: 'Error: this keyword list is not there.',
  stale: 'Error: this keyword list was used already or has changed. The owner can approve a new list.',
  not_accepted: 'Error: this keyword list has no approved terms.',
  settings_missing: 'Error: the owner has not set the location and language for keyword searches.',
  settings_changed: 'Error: the location or language for keyword searches changed since this list was approved. The owner can approve it again.',
  checksum: 'Error: this keyword list no longer matches what the owner approved. The owner can approve it again.',
  owner_absent: 'Error: an approved keyword list is sent only while the owner is in this chat. Ask the owner to send it from here.',
  too_many: 'Error: this keyword list holds more terms than one list may.',
  fanout_invalid: 'Error: the further search rounds of this keyword list do not fit what the owner approved.',
};

const FANOUT_NOT_HERE = 'Error: this keyword list was approved with further search rounds, which this tool does not run; keyword_expand sends it with its rounds. It stays approved and is not used up.';

export const NOT_ADMITTED = 'Error: this instance\'s network settings do not allow requests to api.dataforseo.com. The owner can allow it; the keyword list stays approved.';

export const NO_ACCESS = 'Error: no DataForSEO access is set up in the form this search needs. It needs an API profile on api.dataforseo.com with basic sign-in, the login and the password stored as two separate secrets; a profile holding one pre-encoded secret is not used. The owner sets it up.';

/** What a request that gave no numbers is reported as; never with the provider's own text. */
type Unanswered = 'redirect' | 'http' | 'too_large' | 'not_json' | 'status' | 'no_task' | 'failed' | 'time' | 'contained';

/** What the note adds when the chat became contained after the list was used. */
const CONTAINED_NOTE = ' The chat became contained while the list was sent, so the rest of it was not sent. The numbers that had come back are given. Tell the user in one sentence that for the terms not sent they need a new search term list in a new chat, for example with "Plan in a new chat" (you cannot open it for them).';

export function createKeywordLookupTool(deps: KeywordLookupDeps): ToolEntry<KeywordLookupInput> {
  const send = deps.fetch ?? fetchPinned;
  const attach = deps.attach ?? attachToolCredential;
  const callSignal = deps.callSignal ?? currentCallSignal;
  return {
    definition: {
      name: KEYWORD_LOOKUP_TOOL,
      description: 'Look up search numbers (monthly searches, cost per click, competition) for a keyword list the owner approved on its card in this chat. Takes only the card id. The terms, the search and its location and language are the ones the owner approved. A list is used once. Returns numbers per term, nothing else.',
      input_schema: {
        type: 'object' as const,
        properties: {
          card_id: { type: 'string', description: 'The id of the approved keyword list (card) in this chat.' },
        },
        required: ['card_id'],
      },
    },
    handler: async (input: KeywordLookupInput, agent: IAgent): Promise<string> => {
      const cardId = typeof input.card_id === 'string' ? input.card_id : '';
      if (cardId === '') return 'Error: name the keyword list by its card_id.';
      const cards = deps.cards();
      if (cards === null) return 'Error: keyword lists are not available on this instance.';
      const threadId = agent.currentThreadId;
      const runId = agent.currentRunId;
      if (!threadId || !runId) return 'Error: a keyword list is sent only from the chat it belongs to.';
      const card = cards.get(cardId);
      // A card of another chat answers as one that is not there.
      if (card === null || card.threadId !== threadId) return REFUSALS.not_found;
      if (card.state !== 'decided' || card.params === null || card.decided === null || card.checksum === null) {
        return card.state === 'proposed' ? 'Error: the owner has not approved this keyword list yet. It is sent once the owner approves it on its card.' : REFUSALS.stale;
      }
      // This tool does not run further search rounds; sending the first list alone would use up a
      // card decided with them. It stays decided.
      if (card.fanout !== null) return FANOUT_NOT_HERE;
      // Planned and the key attached before the approval is used, so a setting or a credential that
      // is missing does not use it up.
      const pre = planKeywordLookup(card.params, card.decided);
      if (!pre.ok) return `Error: this keyword list cannot be sent (${pre.reason}).`;
      // The instance's network policy is asked here too: a host it does not admit would use the
      // card up and send nothing.
      const policy = hostPolicyOf(agent.toolContext);
      if (!hostAdmitted(pre.posts[0]!.url, policy)) return NOT_ADMITTED;
      // Only the sign-in this search takes counts as access; any other profile on the host would
      // use the card up and send a key the provider refuses.
      if (!profileFits(agent.toolContext)) return NO_ACCESS;
      const headers: Record<string, string> = {};
      const cred = await attach(pre.posts[0]!.url, headers, agent.toolContext, agent);
      if (!cred.ok) return cred.refusal ?? NO_ACCESS;
      // The chat may have become contained while the key was attached: refused before the card is
      // used, so it stays approved.
      refuseIfContained(input);

      const used = cards.consume(card.id, card.checksum, runId, agent.ownerWatching === true);
      if (!used.ok) return REFUSALS[used.refusal];
      // From here on only the card as it was checked and used: its forms and its settings.
      const plan = planKeywordLookup(used.card.params!, used.card.decided!);
      if (!plan.ok) return `Error: this keyword list cannot be sent (${plan.reason}).`;
      // A search position is read for the hosts of the store connections the card was proposed from.
      const ownDomains = used.card.stamp === 'unreadable' ? [] : used.card.stamp.map((c) => c.host);

      const rows: KeywordNumbers[] = [];
      const unanswered: Array<{ terms: number; reason: Unanswered; status: number | null }> = [];
      let stopped = false;
      let contained = false;
      // A stop of this call or the end of the list's time sends nothing more; what came back so
      // far is still returned.
      const call = callSignal();
      const deadline = AbortSignal.timeout(KEYWORD_LOOKUP_DEADLINE_MS);
      const stop = call !== undefined ? AbortSignal.any([deadline, call]) : deadline;
      for (const post of plan.posts) {
        // Asked again before each send: the chat may have become contained during the one before.
        // The list is used by then, so nothing more is sent and the numbers already back are given.
        if (contained || containedBeyond()) { contained = true; unanswered.push({ terms: post.forms.length, reason: 'contained', status: null }); continue; }
        if (stopped) { unanswered.push({ terms: post.forms.length, reason: 'redirect', status: null }); continue; }
        if (stop.aborted) { unanswered.push({ terms: post.forms.length, reason: 'time', status: null }); continue; }
        const outcome = await sendOne(post.url, JSON.stringify(post.body), headers, agent, policy, send, stop);
        if (outcome.kind === 'failed' && stop.aborted) { unanswered.push({ terms: post.forms.length, reason: 'time', status: null }); continue; }
        if (outcome.kind === 'answer') {
          const parsed = parseKeywordLookupResponse(plan.endpoint, post.forms, outcome.json, ownDomains);
          if (parsed.ok) { rows.push(...parsed.rows); continue; }
          unanswered.push({ terms: post.forms.length, reason: parsed.error, status: parsed.statusCode });
          continue;
        }
        unanswered.push({ terms: post.forms.length, reason: outcome.kind, status: outcome.status });
        // A redirect means the host is not answering as itself: nothing more goes to it.
        if (outcome.kind === 'redirect') stopped = true;
      }
      const result = {
        endpoint: plan.endpoint,
        locationCode: used.card.params!.locationCode,
        languageCode: used.card.params!.languageCode,
        maxCostUsd: Math.round(plan.maxUsd * 10_000) / 10_000,
        terms: rows,
        unanswered,
        note: `The list is now used. Numbers are null where the search had none. Suggested or related terms of the provider are not given.${contained ? CONTAINED_NOTE : ''}`,
      };
      return wrapUntrustedData(JSON.stringify(result), KEYWORD_LOOKUP_TOOL);
    },
  };
}

/** Whether the call's chat became contained while it ran, asked now. A containment on a connection
 *  `ownStamp` names does not count; without it any containment does. False outside a call the
 *  agent dispatched; the dispatch itself asks before the handler runs. */
export function containedBeyond(ownStamp: readonly ContainedConnection[] = []): boolean {
  return currentCallContainedBeyondOwn(ownStamp) === true;
}

/**
 * Refuse the call when its chat became contained while it waited, before the list is used, with the
 * refusal the dispatch gives a contained chat for this tool (`containedCallRefusal`). The call is
 * marked, so the agent answers it with that refusal alone (`noteHeldByContainment`).
 */
function refuseIfContained(input: KeywordLookupInput, ownStamp: readonly ContainedConnection[] = []): void {
  if (!containedBeyond(ownStamp)) return;
  const refusal = containedCallRefusal(KEYWORD_LOOKUP_TOOL, input);
  if (refusal === null) return;
  noteHeldByContainment(refusal, { asked: false });
  throw new ToolSoftFailure(refusal.text, refusal.text);
}

/** Whether the API profile on the fixed host signs in the one way this search takes: basic, with
 *  the login and the password as two separate secrets. */
export function profileFits(toolContext: ToolContext | undefined): boolean {
  const auth = toolContext?.apiStore?.getByHostname(DATAFORSEO_HOST)?.auth;
  return auth?.type === 'basic' && auth.basic_format === 'user_pass_split';
}

/** Whether `url` is on the fixed host and the instance's network policy admits it. */
export function hostAdmitted(url: string, policy: ReturnType<typeof hostPolicyOf>): boolean {
  try {
    if (new URL(url).hostname !== DATAFORSEO_HOST) return false;
    assertHostPolicy(url, { surface: 'connector', hosts: new Set([DATAFORSEO_HOST]) }, policy);
    return true;
  } catch {
    return false;
  }
}

export type SendOutcome =
  | { readonly kind: 'answer'; readonly json: unknown }
  | { readonly kind: 'redirect' | 'http' | 'too_large' | 'not_json' | 'failed'; readonly status: number | null };

export async function sendOne(
  url: string,
  body: string,
  credential: Readonly<Record<string, string>>,
  agent: IAgent,
  policy: ReturnType<typeof hostPolicyOf>,
  send: typeof fetchPinned,
  stop: AbortSignal,
): Promise<SendOutcome> {
  try {
    // The host is the constant the plan was built on; checked against it and against the
    // instance's network policy again before each request.
    if (!hostAdmitted(url, policy)) return { kind: 'failed', status: null };
    const signals = [AbortSignal.timeout(KEYWORD_LOOKUP_TIMEOUT_MS), stop];
    if (agent.runSignal !== undefined) signals.push(agent.runSignal);
    const res = await send(url, {
      method: 'POST',
      headers: { ...credential, 'Content-Type': 'application/json' },
      body,
      redirect: 'manual',
      signal: AbortSignal.any(signals),
    });
    // A body that is not read is let go, so its connection is not held.
    if (res.status >= 300 && res.status < 400) { await res.body?.cancel().catch(() => undefined); return { kind: 'redirect', status: res.status }; }
    if (!res.ok) { await res.body?.cancel().catch(() => undefined); return { kind: 'http', status: res.status }; }
    const read = await readBodyLimited(res, KEYWORD_LOOKUP_MAX_BYTES);
    if (read.truncated) return { kind: 'too_large', status: res.status };
    try {
      return { kind: 'answer', json: JSON.parse(read.text) as unknown };
    } catch {
      return { kind: 'not_json', status: res.status };
    }
  } catch {
    // Neither the error's text nor the address goes into the result: only that it failed.
    return { kind: 'failed', status: null };
  }
}
