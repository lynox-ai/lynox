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
 * is refused. Before it is used, that chat is held for every store connection the card is stamped
 * with, so what comes back about the catalog goes when the store connection is removed.
 *
 * What comes back is numbers per decided form (`keyword-lookup.ts`); every string of the response is
 * dropped. The result is still wrapped as data from outside: it is what a third party answered.
 */
import { DATAFORSEO_HOST } from '../../core/dataforseo-endpoints.js';
import { wrapUntrustedData } from '../../core/data-boundary.js';
import type { KeywordCardRefusal, KeywordCardStore } from '../../core/keyword-cards.js';
import { KEYWORD_CPC_CURRENCY, KEYWORD_MONEY_NOTE, parseKeywordLookupResponse, planKeywordLookup, type KeywordNumbers } from '../../core/keyword-lookup.js';
import { currentCallContainedBeyondOwn, currentCallSignal, noteHeldByContainment, TOOL_CALL_TIMEOUT_MS } from '../../core/call-connection.js';
import { containThreadFromStamp, containedCallRefusal, containedStoreToolsOpen, type ContainedConnection, type ContainedRefusal, type Stamp } from '../../core/containment.js';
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
  /** Time all requests of one list may take together; {@link KEYWORD_LOOKUP_DEADLINE_MS}. Replaceable in tests only. */
  readonly deadlineMs?: number;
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

const FANOUT_NOT_HERE = 'Error: this keyword list was approved with further search rounds, which this tool does not run. keyword_expand sends it with its rounds. It stays approved and is not used up.';

export const NOT_ADMITTED = 'Error: this instance\'s network settings do not allow requests to api.dataforseo.com. The owner can allow it; the keyword list stays approved.';

export const NO_ACCESS = 'Error: no DataForSEO access is set up in the form this search needs. It needs an API profile on api.dataforseo.com with basic sign-in, the login and the password stored as two separate secrets; a profile holding one pre-encoded secret is not used. The owner sets it up.';

/** What a request that gave no numbers is reported as; never with the provider's own text. */
type Unanswered = 'redirect' | 'http' | 'too_large' | 'not_json' | 'status' | 'no_task' | 'failed' | 'time' | 'contained';

/** What the note adds when the chat became contained after the list was used. */
const CONTAINED_NOTE = ' While the list was sent, this chat read data through a store connection, or this engine could not read whether it did, so the rest of it was not sent. The numbers that had come back are given. Tell the user in one sentence that for the terms not sent they need a new search term list in a new chat, for example with "Plan in a new chat" (you cannot open it for them).';

export function createKeywordLookupTool(deps: KeywordLookupDeps): ToolEntry<KeywordLookupInput> {
  const send = deps.fetch ?? fetchPinned;
  const attach = deps.attach ?? attachToolCredential;
  const callSignal = deps.callSignal ?? currentCallSignal;
  const deadlineMs = deps.deadlineMs ?? KEYWORD_LOOKUP_DEADLINE_MS;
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
      const noAccess = await accessRefusal(pre.posts[0]!.url, agent, attach);
      if (noAccess !== null) return noAccess;
      const headers: Record<string, string> = {};
      const cred = await attach(pre.posts[0]!.url, headers, agent.toolContext, agent);
      if (!cred.ok) return cred.refusal ?? NO_ACCESS;
      // Only with the contained-tools switch on does this tool run in a chat that read a store; off,
      // the dispatch refuses it there, and every step below is the one it was before the switch.
      const open = containedStoreToolsOpen();
      // On, asked before the chat is bound, so a call that consume would refuse binds nothing;
      // consume asks again, and a race it loses after the bind leaves the card's own chat bound to
      // the connections it proposed the card from, which it holds already.
      if (open && agent.ownerWatching !== true) return REFUSALS.owner_absent;
      // On, the chat holds the card's own connections by design: the card was proposed in it. Only a
      // containment beyond them counts as the chat becoming contained.
      const ownStamp = open && card.stamp !== 'unreadable' ? card.stamp : [];
      // The chat may have become contained while the key was attached: refused before the card is
      // used, so it stays approved.
      refuseIfContained(KEYWORD_LOOKUP_TOOL, input, ownStamp);
      if (open) {
        // The numbers come back about the store's catalog forms: the chat that gets them is held for
        // every connection of the card before the card is used, as a chat that reads stamped data is.
        const unbound = bindChatToCard(KEYWORD_LOOKUP_TOOL, agent, threadId, card.stamp);
        if (unbound !== null) return unbound;
      }

      const used = cards.consume(card.id, card.checksum, runId, agent.ownerWatching === true);
      if (!used.ok) return REFUSALS[used.refusal];
      // From here on only the card as it was checked and used: its forms and its settings.
      const plan = planKeywordLookup(used.card.params!, used.card.decided!);
      if (!plan.ok) return `Error: this keyword list cannot be sent (${plan.reason}).`;
      // A search position is read for the hosts of the store connections the card was proposed from.
      const ownDomains = used.card.stamp === 'unreadable' ? [] : used.card.stamp.map((c) => c.host);
      // On, this call held the chat for the card's connections above, so those do not count as the
      // chat becoming contained while the list is sent; any other one does.
      const heldByThisCall = open && used.card.stamp !== 'unreadable' ? used.card.stamp : [];

      const rows: KeywordNumbers[] = [];
      const unanswered: Array<{ terms: number; reason: Unanswered; status: number | null }> = [];
      let stopped = false;
      let contained = false;
      // A stop of this call or the end of the list's time sends nothing more; what came back so
      // far is still returned.
      const call = callSignal();
      const deadline = AbortSignal.timeout(deadlineMs);
      const stop = call !== undefined ? AbortSignal.any([deadline, call]) : deadline;
      for (const post of plan.posts) {
        // Asked again before each send: the chat may have become contained during the one before.
        // The list is used by then, so nothing more is sent and the numbers already back are given.
        if (contained || containedBeyond(heldByThisCall)) { contained = true; unanswered.push({ terms: post.forms.length, reason: 'contained', status: null }); continue; }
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
        cpcCurrency: KEYWORD_CPC_CURRENCY,
        terms: rows,
        unanswered,
        note: `The list is now used. Numbers are null where the search had none. ${KEYWORD_MONEY_NOTE} Suggested or related terms of the provider are not given.${contained ? CONTAINED_NOTE : ''}`,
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
 * Refuse a call of `tool` when its chat became contained while it waited, before the list is used, with
 * the refusal the dispatch gives a contained chat for that tool (`containedCallRefusal`). The call is
 * marked, so the agent answers it with that refusal alone (`noteHeldByContainment`). With the
 * contained-tools switch on the dispatch lets the tool through in a contained chat, so a
 * containment beyond the card's own connections is refused here with {@link BEYOND_CARD}: the numbers
 * would land in a chat that holds another store's data.
 */
export function refuseIfContained(tool: string, input: unknown, ownStamp: readonly ContainedConnection[]): void {
  if (!containedBeyond(ownStamp)) return;
  const refusal = containedCallRefusal(tool, input) ?? BEYOND_CARD;
  noteHeldByContainment(refusal, { asked: false });
  throw new ToolSoftFailure(refusal.text, refusal.text);
}

/** Whether the API profile on the fixed host signs in the one way this search takes: basic, with
 *  the login and the password as two separate secrets. */
export function profileFits(toolContext: ToolContext | undefined): boolean {
  const auth = toolContext?.apiStore?.getByHostname(DATAFORSEO_HOST)?.auth;
  return auth?.type === 'basic' && auth.basic_format === 'user_pass_split';
}

/**
 * Null when the profile on the fixed host fits ({@link profileFits}); else the refusal. With more
 * than one profile on the host, at least one of them with a credential, and a vault, the attach's
 * own refusal names them and asks which to keep: it attaches nothing then, and nothing is sent.
 * Every other misfit, a conflict of profiles without a credential included, is {@link NO_ACCESS}.
 */
export async function accessRefusal(url: string, agent: IAgent, attach: typeof attachToolCredential): Promise<string | null> {
  if (profileFits(agent.toolContext)) return null;
  if (agent.toolContext?.apiStore?.getHostConflict(DATAFORSEO_HOST) !== undefined) {
    const cred = await attach(url, {}, agent.toolContext, agent);
    if (!cred.ok && cred.refusal !== null) return cred.refusal;
  }
  return NO_ACCESS;
}

const NOT_BOUND = 'Error: this keyword list was not sent from this chat because lynox could not check which chats may send it. This is a fault of this instance. The list stays approved.';
/** With the contained-tools switch on: the chat read another store since the card was made. A card is
 *  sent only from its own chat, so it is sent from none (U-748). */
const BEYOND_CARD_TEXT =
  'Error: this chat has read data through another store connection since this search term list was made, so the list is not sent, from this chat or from any other. '
  + 'Tell the user in one sentence that for search numbers they need a new search term list in a new chat, for example with "Plan in a new chat" (you cannot open it for them).';
const BEYOND_CARD: ContainedRefusal = Object.freeze({ reason: 'contained_call', text: BEYOND_CARD_TEXT });
const ERASING = 'Error: the store connection of this keyword list is being removed, so the list is not sent.';

/**
 * `null` when the chat holds every connection of the card's stamp, after containing it for those it
 * does not hold yet (`containThreadFromStamp`); else the refusal. A card whose stamp cannot be read,
 * an engine without the containment store, a connection being erased, or a containment that does
 * not hold refuses: what comes back about one store's catalog must not land in a chat that the
 * erasure of that store would not find.
 *
 * Unlike the read rule (`stamp-read-rule.ts`) it does not ask for the shell isolation: that rule
 * decides whether stamped data kept apart from the chat may be shown in one. The numbers here are
 * kept nowhere apart from the chat; they are a result in its own run content, like any other result
 * the contained chat gets, and the erasure of the connection finds them through the containment.
 */
export function bindChatToCard(tool: string, agent: IAgent, threadId: string, stamp: Stamp | 'unreadable'): string | null {
  if (stamp === 'unreadable') return NOT_BOUND;
  const containment = agent.toolContext?.containment ?? null;
  if (containment === null) return NOT_BOUND;
  if (stamp.some((c) => containment.erasing(c))) return ERASING;
  if (containment.holdsStamp(threadId, stamp)) return null;
  try {
    containThreadFromStamp({ containment, threadStore: agent.toolContext?.threadStore ?? null }, threadId, stamp);
  } catch (err: unknown) {
    // The operator gets the class of the failure, no id; the chat is told only that it was not sent.
    process.stderr.write(`⚠ ${tool}: containing the chat for its card failed (${err instanceof Error ? err.name : typeof err}) — refused\n`);
    return NOT_BOUND;
  }
  return containment.holdsStamp(threadId, stamp) ? null : NOT_BOUND;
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
