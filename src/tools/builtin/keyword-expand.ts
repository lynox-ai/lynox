/**
 * `keyword_expand`: runs the fan-out the owner decided with a keyword card. Round after round it
 * sends terms to the expansion endpoint the owner chose, picks the next round's terms by the rule the
 * owner chose, and stops at the rounds, the cost cap or the end of the turn, whichever comes first.
 *
 * It is held to everything `keyword_lookup` is held to: the model names a card and nothing more;
 * every request is built by the engine from the card, to the fixed host, with the key of the API
 * profile on that host; a redirect is refused; the card is used once, by compare-and-set, only while
 * the owner watches from the card's own chat; and before it is used, that chat is held for every
 * store connection the card is stamped with. Each round is recorded on the card before it is sent,
 * so the owner sees every term that went out, and a round the rest of the cap does not hold is not
 * sent at all.
 *
 * Further terms the rounds bring back are a third party's text. They go to the card as candidates,
 * which only the owner sees, and may be sent in a later round of the same run (`keyword-expand.ts`).
 * The model gets numbers for the decided terms only: no further term, no number of one.
 */
import { wrapUntrustedData } from '../../core/data-boundary.js';
import { CATALOG_TERMS_MAX } from '../../core/shop-catalog-terms.js';
import { fanoutRoundCents, fanoutSpentCents, type KeywordCard, type KeywordCardParams, type KeywordCardStore, type KeywordFanout } from '../../core/keyword-cards.js';
import { expandFoundIn, KEYWORD_EXPAND_ROUND_READ_MAX, pickExpandRound } from '../../core/keyword-expand.js';
import { KEYWORD_CPC_CURRENCY, KEYWORD_MONEY_NOTE, parseKeywordLookupResponse, planKeywordLookup, type KeywordNumbers } from '../../core/keyword-lookup.js';
import { currentCallSignal } from '../../core/call-connection.js';
import { containedStoreToolsOpen } from '../../core/containment.js';
import { fetchPinned } from '../../core/network-guard.js';
import { hostPolicyOf } from '../../core/tool-context.js';
import type { IAgent, ToolEntry } from '../../types/index.js';
import { attachToolCredential } from './http.js';
import {
  bindChatToCard, containedBeyond, hostAdmitted, KEYWORD_LOOKUP_DEADLINE_MS, NO_ACCESS, NOT_ADMITTED, accessRefusal,
  REFUSALS, refuseIfContained, sendOne,
} from './keyword-lookup.js';

export const KEYWORD_EXPAND_TOOL = 'keyword_expand';

interface KeywordExpandInput {
  card_id?: unknown;
}

export interface KeywordExpandDeps {
  readonly cards: () => KeywordCardStore | null;
  /** The send; `fetchPinned` (no redirect followed). Replaceable in tests only. */
  readonly fetch?: typeof fetchPinned;
  /** The credential attach; `attachToolCredential`. Replaceable in tests only. */
  readonly attach?: typeof attachToolCredential;
  /** The stop of this one call; `currentCallSignal`. Replaceable in tests only. */
  readonly callSignal?: () => AbortSignal | undefined;
}

const NO_FANOUT = 'Error: this keyword list was approved without further search rounds. keyword_lookup sends it.';

const CAP_TOO_LOW = 'Error: the cost cap of this keyword list is too low for its first round. It is not used up. The owner can approve a new list with a higher cap or fewer terms per round.';

/** Why the run sent no further round. */
type Stop = 'rounds' | 'no_terms' | 'cap' | 'card' | 'time' | 'contained' | 'redirect';

type Unanswered = 'redirect' | 'http' | 'too_large' | 'not_json' | 'status' | 'no_task' | 'failed' | 'time' | 'contained';

const STOP_NOTE: Readonly<Record<Stop, string>> = {
  rounds: 'All rounds the owner approved were sent.',
  no_terms: 'No further term was left to send.',
  cap: 'The next round was not sent: what is left of the cost cap is too low for it.',
  card: 'The next round was not sent: lynox could not prepare it or record it on the card first.',
  time: 'The run was stopped or ran out of time, so no further round was sent.',
  contained: 'During the run this chat read data through a store connection, or this engine could not read whether it did, so nothing more was sent. The numbers that had come back are given. Tell the user in one sentence that for a further search they need a new search term list in a new chat, for example with "Plan in a new chat" (you cannot open it for them).',
  redirect: 'The search provider answered with a redirect, so nothing more was sent to it.',
};

export function createKeywordExpandTool(deps: KeywordExpandDeps): ToolEntry<KeywordExpandInput> {
  const send = deps.fetch ?? fetchPinned;
  const attach = deps.attach ?? attachToolCredential;
  const callSignal = deps.callSignal ?? currentCallSignal;
  return {
    definition: {
      name: KEYWORD_EXPAND_TOOL,
      description: 'Run the further search rounds the owner approved with a keyword list on its card in this chat. Takes only the card id. The terms, the endpoint, the rounds, the terms per round, the cost cap and how the next round is picked are the ones the owner approved. A list is used once. Returns numbers per approved term. Further terms the rounds find go to the card for the owner, may be sent in a later round, and are not returned.',
      input_schema: {
        type: 'object' as const,
        properties: {
          card_id: { type: 'string', description: 'The id of the approved keyword list (card) in this chat.' },
        },
        required: ['card_id'],
      },
    },
    handler: async (input: KeywordExpandInput, agent: IAgent): Promise<string> => {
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
      if (card.fanout === null) return NO_FANOUT;
      // The first round planned, priced and the key attached before the approval is used, so a
      // setting, a credential or a cap that does not hold it does not use the card up.
      const firstForms = pickExpandRound({ rule: card.fanout.rule, perRound: card.fanout.perRound, decided: card.decided, candidates: [], sent: new Set(), volume: new Map() });
      const pre = planKeywordLookup(roundParams(card.params, card.fanout), firstForms);
      if (!pre.ok) return `Error: this keyword list cannot be sent (${pre.reason}).`;
      if (fanoutRoundCents(card.fanout.endpoint, firstForms) > card.fanout.capCents) return CAP_TOO_LOW;
      const policy = hostPolicyOf(agent.toolContext);
      if (!hostAdmitted(pre.posts[0]!.url, policy)) return NOT_ADMITTED;
      const noAccess = await accessRefusal(pre.posts[0]!.url, agent, attach);
      if (noAccess !== null) return noAccess;
      const headers: Record<string, string> = {};
      const cred = await attach(pre.posts[0]!.url, headers, agent.toolContext, agent);
      if (!cred.ok) return cred.refusal ?? NO_ACCESS;
      // The same steps as `keyword_lookup`, in the same order: only with the contained-tools switch on
      // does this tool run in a chat that read a store. On, an absent owner is refused before the chat
      // is bound; the card's own connections do not count as the chat becoming contained; and the chat
      // that gets the numbers is held for all of them before the card is used.
      const open = containedStoreToolsOpen();
      if (open && agent.ownerWatching !== true) return REFUSALS.owner_absent;
      refuseIfContained(KEYWORD_EXPAND_TOOL, input, open && card.stamp !== 'unreadable' ? card.stamp : []);
      if (open) {
        const unbound = bindChatToCard(KEYWORD_EXPAND_TOOL, agent, threadId, card.stamp);
        if (unbound !== null) return unbound;
      }

      const used = cards.consume(card.id, card.checksum, runId, agent.ownerWatching === true);
      if (!used.ok) return REFUSALS[used.refusal];
      // From here on only the card as it was checked and used.
      const fanout = used.card.fanout!;
      const params = roundParams(used.card.params!, fanout);
      const decided = used.card.decided!;
      const decidedSet = new Set(decided);
      // On, the chat is held for the card's connections by design, so those do not end the run; any
      // other one does, before the next round and before the next request of a round.
      const heldByThisCall = open && used.card.stamp !== 'unreadable' ? used.card.stamp : [];

      const rows = new Map<string, KeywordNumbers>();
      const unanswered: Array<{ round: number; terms: number; reason: Unanswered; status: number | null }> = [];
      const rounds: Array<{ round: number; termsSent: number; maxCostUsd: number }> = [];
      const sent = new Set<string>();
      const volume = new Map<string, number | null>();
      let current: KeywordCard = used.card;
      let stoppedBy: Stop = 'rounds';
      const call = callSignal();
      const deadline = AbortSignal.timeout(KEYWORD_LOOKUP_DEADLINE_MS);
      const stop = call !== undefined ? AbortSignal.any([deadline, call]) : deadline;

      rounds: for (let round = 1; round <= fanout.rounds; round += 1) {
        if (stop.aborted) { stoppedBy = 'time'; break; }
        if (containedBeyond(heldByThisCall)) { stoppedBy = 'contained'; break; }
        const forms = pickExpandRound({ rule: fanout.rule, perRound: fanout.perRound, decided, candidates: current.candidates, sent, volume });
        if (forms.length === 0) { stoppedBy = 'no_terms'; break; }
        // The cap is asked before the round is recorded or sent: a round the rest does not hold
        // is not sent. The card refuses the same round too; this is the run's own line.
        if (fanoutSpentCents(current.sentRounds) + fanoutRoundCents(fanout.endpoint, forms) > fanout.capCents) { stoppedBy = 'cap'; break; }
        const plan = planKeywordLookup(params, forms);
        if (!plan.ok) { stoppedBy = 'card'; break; }
        // Recorded before it is sent, so the card shows every term that may have gone out.
        const recorded = cards.recordRound(used.card.id, runId, { endpoint: fanout.endpoint, sent: forms });
        if (!recorded.ok) { stoppedBy = 'card'; break; }
        current = recorded.card;
        for (const f of forms) sent.add(f);
        rounds.push({ round, termsSent: forms.length, maxCostUsd: Math.round(plan.maxUsd * 10_000) / 10_000 });
        // Further terms of this round. New ones (neither decided nor on the card yet) are taken up to
        // as many as a card can hold, since a card takes no more candidates than that; terms already
        // known do not use that room. Apart from that, the round reads at most
        // KEYWORD_EXPAND_ROUND_READ_MAX terms from all its answers together, known ones included.
        const known = new Set<string>([...decided, ...current.candidates]);
        const found = new Set<string>();
        let read = 0;
        let halt: Stop | null = null;
        for (const post of plan.posts) {
          if (halt === null && containedBeyond(heldByThisCall)) halt = 'contained';
          if (halt === null && stop.aborted) halt = 'time';
          if (halt !== null) { unanswered.push({ round, terms: post.forms.length, reason: halt === 'time' ? 'time' : halt === 'redirect' ? 'redirect' : 'contained', status: null }); continue; }
          const outcome = await sendOne(post.url, JSON.stringify(post.body), headers, agent, policy, send, stop);
          if (outcome.kind === 'failed' && stop.aborted) { halt = 'time'; unanswered.push({ round, terms: post.forms.length, reason: 'time', status: null }); continue; }
          if (outcome.kind !== 'answer') {
            unanswered.push({ round, terms: post.forms.length, reason: outcome.kind, status: outcome.status });
            if (outcome.kind === 'redirect') halt = 'redirect';
            continue;
          }
          const parsed = parseKeywordLookupResponse(fanout.endpoint, post.forms, outcome.json, []);
          if (!parsed.ok) { unanswered.push({ round, terms: post.forms.length, reason: parsed.error, status: parsed.statusCode }); continue; }
          // Numbers go out for decided terms only; a candidate's numbers stay here.
          for (const row of parsed.rows) {
            if (decidedSet.has(row.term) && !rows.has(row.term)) rows.set(row.term, row);
          }
          for (const f of read >= KEYWORD_EXPAND_ROUND_READ_MAX ? [] : expandFoundIn(fanout.endpoint, outcome.json, params)) {
            if (read >= KEYWORD_EXPAND_ROUND_READ_MAX) break;
            read += 1;
            if (!known.has(f.form) && !found.has(f.form)) {
              if (found.size >= CATALOG_TERMS_MAX) continue;
              found.add(f.form);
            }
            const before = volume.get(f.form);
            if (before === undefined || (f.searchVolume !== null && (before === null || f.searchVolume > before))) volume.set(f.form, f.searchVolume);
          }
        }
        if (found.size > 0) {
          const added = cards.addCandidates(used.card.id, runId, [...found]);
          if (added.ok) current = added.card;
          // Only what a later round may still send is kept for picking.
          const keep = new Set([...decided, ...current.candidates]);
          for (const f of volume.keys()) if (!keep.has(f)) volume.delete(f);
        }
        if (halt !== null) { stoppedBy = halt; break rounds; }
      }

      const result = {
        endpoint: fanout.endpoint,
        locationCode: params.locationCode,
        languageCode: params.languageCode,
        rounds,
        maxCostUsd: Math.round(rounds.reduce((s, r) => s + r.maxCostUsd, 0) * 10_000) / 10_000,
        cpcCurrency: KEYWORD_CPC_CURRENCY,
        terms: decided.filter((f) => rows.has(f)).map((f) => rows.get(f)!),
        // Approved terms no round sent: the rounds ended, or did not reach them, before they went out.
        notSent: decided.filter((f) => !sent.has(f)),
        unanswered,
        stoppedBy,
        note: `The list is now used. ${STOP_NOTE[stoppedBy]} Numbers are given for the approved terms that were sent, null where the search had none. ${KEYWORD_MONEY_NOTE} notSent lists the approved terms no round sent. Further terms the rounds found may have been sent in a later round. They are on the card for the owner to look at and are not given here.`,
      };
      return wrapUntrustedData(JSON.stringify(result), KEYWORD_EXPAND_TOOL);
    },
  };
}

/** Where a round goes: the fan-out's endpoint, with the location and language the owner decided. */
function roundParams(params: KeywordCardParams, fanout: KeywordFanout): KeywordCardParams {
  return { endpoint: fanout.endpoint, locationCode: params.locationCode, languageCode: params.languageCode };
}
