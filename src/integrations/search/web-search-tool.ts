import type { IAgent, ToolEntry } from '../../types/index.js';
import type { ToolContext } from '../../core/tool-context.js';
import type { SearchDegradation, SearchProvider, SearchResult } from './search-provider.js';
import { searchDegradation } from './search-provider.js';
import { extractContent } from './content-extractor.js';
import { getErrorMessage } from '../../core/utils.js';
import { ToolSoftFailure } from '../../core/tool-soft-failure.js';
import { debitInRunHelperCost } from '../../core/metered-request.js';
import { recordSessionCost } from '../../core/session-budget.js';
import { rerankSearchResults } from './search-reranker.js';
import { currentCallSignal, currentCallTargetOrigin } from '../../core/call-connection.js';
import { delegatedRedirects, httpTarget, outwardReadRecorder } from '../../core/audit-log.js';
import { isOwnerPrincipal } from '../../core/request-principal.js';
import { turnIsLocked } from '../../core/mandate-tool-lock.js';
import { carriesAddress, hostTargets } from '../../core/send-target.js';

export { crossHostRedirectGuard, maskedHost, readHopsGuarded } from '../../core/read-hops.js';
import { crossHostRedirectGuard, readHopsGuarded } from '../../core/read-hops.js';
import { mayHoldVaultValue } from '../../core/allowed-targets.js';

interface WebSearchInput {
  action: 'search' | 'read';
  query?: string | undefined;
  url?: string | undefined;
  max_results?: number | undefined;
  topic?: 'general' | 'news' | 'finance' | 'science' | undefined;
  time_range?: 'day' | 'week' | 'month' | 'year' | undefined;
}

const ENRICH_TOP_N = 3;
const ENRICH_MAX_CHARS = 4000;

/**
 * Enrich search results that lack full content (e.g. SearXNG snippets)
 * by fetching the top N pages via content extractor.
 */
async function enrichResults(results: SearchResult[], ctx?: ToolContext | undefined): Promise<SearchResult[]> {
  const toEnrich = results.slice(0, ENRICH_TOP_N).filter(r => !r.content);
  if (toEnrich.length === 0) return results;

  // Race enrichment against a 10s timeout to keep search responsive. When the timeout wins,
  // the page reads still running are aborted, not left to run on to their own 30 s limit.
  const giveUp = new AbortController();
  const enrichmentPromise = Promise.allSettled(
    toEnrich.map(async (r) => {
      const extracted = await extractContent(r.url, ENRICH_MAX_CHARS, ctx, undefined, giveUp.signal);
      return { url: r.url, content: extracted.content };
    }),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<PromiseSettledResult<{ url: string; content: string }>[]>(
    // run-group-starter: cleared when the race settles; it aborts this search's page reads and reports no spend.
    resolve => { timer = setTimeout(() => { giveUp.abort(); resolve([]); }, 10_000); },
  );
  const enriched = await Promise.race([enrichmentPromise, timeout]).finally(() => clearTimeout(timer));

  const contentMap = new Map<string, string>();
  for (const result of enriched) {
    if (result.status === 'fulfilled') {
      contentMap.set(result.value.url, result.value.content);
    }
  }

  return results.map((r) => {
    const content = contentMap.get(r.url);
    return content ? { ...r, content } : r;
  });
}

/**
 * The tool's own word before a degraded search's results (`SearchDegradation`): the hits stay, so
 * a search on its last engine still answers, but the model is told they may not match the query
 * and that the user is to hear the search is degraded. It stands outside the untrusted block, so
 * it carries counts only: the engine names come from the search backend.
 */
export function degradedSearchNote(d: SearchDegradation): string {
  const from = d.answering.length === 1
    ? 'Only one web engine answered, so the results may not match the query.'
    : 'No web engine answered.';
  const n = d.unresponsive.length;
  const engines = n === 1 ? '1 web search engine' : `${String(n)} web search engines`;
  return `Search degraded: ${engines} did not answer this search. ${from} `
    + 'Check every result against the query before you use it. Tell the user that the web search only partly worked this time '
    + 'and that the results may not fit, and offer to search again later or with other words.';
}

function formatSearchResults(results: SearchResult[]): string {
  if (results.length === 0) return 'No results found.';
  return results.map((r, i) => {
    const parts = [`${i + 1}. **${r.title}**`, `   ${r.url}`, `   ${r.snippet}`];
    if (r.publishedDate) parts.push(`   Published: ${r.publishedDate}`);
    if (r.content) parts.push(`\n   ---\n   ${r.content.slice(0, 5000)}`);
    return parts.join('\n');
  }).join('\n\n');
}

/**
 * Detect when a web_research call is API-setup-related. Heuristic — false
 * positives are cheap (extra reminder) and false negatives are the cost we
 * shipped this for (Haiku ignoring the system-prompt HARD RULES because
 * the docs themselves don't carry the reminder).
 *
 * Triggers on:
 *  - URL host: `developer.*`, `developers.*`, `*.dev` (Shopify/Stripe/etc.)
 *  - URL path: `/api`, `/admin/api`, `/docs/api`, `oauth`, `/scopes`, `/auth`
 *  - Search query mentioning: API / OAuth / scopes / auth / access token /
 *    custom app / webhook / integration / endpoint
 */
function looksLikeApiSetupResearch(query?: string, url?: string): boolean {
  const hostRe = /\b(developer|developers)\./i;
  const tldRe = /\.dev(\/|$)/i;
  const pathRe = /\/(api|oauth|scopes?|admin\/api|docs\/api|auth(?:entication)?|access[-_]?token)\b/i;
  const queryRe = /\b(api|oauth|scope|auth(?:entication)?|access[-_ ]?token|custom app|webhook|integration|endpoint|client[-_ ]?(?:id|secret))\b/i;
  if (url && (hostRe.test(url) || tldRe.test(url) || pathRe.test(url))) return true;
  if (query && queryRe.test(query)) return true;
  return false;
}

/** Reminder block appended OUTSIDE the untrusted_data wrap so the model
 *  treats it as system guidance, not page content. Kept short — the system
 *  prompt already has the full HARD RULES; this is the just-in-time
 *  pointer the model sees right next to the docs it's about to act on. */
const API_SETUP_REMINDER_STORE_LINE = '- Hold `ask_secret` until the user explicitly signals readiness ("done", "have the token"). Don\'t open the secret prompt mid-walkthrough.';
const API_SETUP_AGENT_REMINDER = `
**Agent reminder (auto-injected because this looks like API-setup research):**
- Match the user's stated use case to the scopes/permissions in these docs. Don't default to read-only — if the user said "optimize", "update", "sync", "post", "manage", they need \`write_*\` scopes too. Cite the exact scope names from the docs you just read.
- Don't recommend any scope / endpoint / UI path you didn't see in these results. If the docs are incomplete, do another web_research call before guiding the user.
${API_SETUP_REMINDER_STORE_LINE}`;

/** The reminder a locked turn (a mandate's) gets: no key is entered there (U-185). */
const API_SETUP_AGENT_REMINDER_LOCKED = API_SETUP_AGENT_REMINDER.replace(API_SETUP_REMINDER_STORE_LINE,
  '- In this session no key is entered: when the walkthrough reaches the credential, tell the user that the owner of this instance has to store it.');

/** The reminder for this turn: the locked one in a locked turn. */
function apiSetupReminder(agent: IAgent): string {
  return turnIsLocked(agent.principal) ? API_SETUP_AGENT_REMINDER_LOCKED : API_SETUP_AGENT_REMINDER;
}

export function createWebSearchTool(provider: SearchProvider): ToolEntry<WebSearchInput> {
  return {
    // A read of a page names it, host and path. A search names only that it searched: its
    // text can carry a customer's name, and the trail holds no content.
    outwardRead: (input) => (input.action === 'read' && typeof input.url === 'string' ? httpTarget('GET', input.url) : 'search'),
    // Once foreign content is in the conversation, a read address can carry data out: a page that
    // was read can ask for `https://<what the chat holds>.host/<more of it>?q=<and more>`. Such a
    // read goes through the same origin check as a send, to the host of its address; an address
    // that carries another one is asked about whatever its host (`readCarriesAddress`). Without a
    // question it passes when the owner named that host, or when a search in this conversation
    // listed exactly this address as a result (`readAddress`). A read the check stopped at follows
    // no redirect to another host (`crossHostRedirectGuard`).
    sendTargetsWhenLatched: (input) => (input.action === 'read' && typeof input.url === 'string' ? hostTargets(input.url) : null),
    readCarriesAddress: (input) => input.action === 'read' && typeof input.url === 'string' && carriesAddress(input.url),
    readAddress: (input) => (input.action === 'read' && typeof input.url === 'string' ? input.url : null),
    readUrl: (input) => (input.action === 'read' && typeof input.url === 'string' ? input.url : null),
    definition: {
      name: 'web_research',
      description: `Search the web or read a URL. Provider: ${provider.name}.

Action "search": query a public search engine. Query formulation matters more than most tools — this feeds Google/Bing/DDG, not a vector store.

QUERY RULES:
- Use 2-4 high-signal terms. Prefer nouns, proper names, product names.
- NO year qualifiers ("2024", "2025") — use time_range if recency matters.
- NO country/region codes ("DACH", "Germany", "EU") — engines treat these as noise.
- NO stacked modifiers ("free tier pricing rate limits"). Pick ONE angle per query; run a follow-up search for the next angle.
- If first results look off-topic or empty, REFORMULATE with fewer/different terms. Do not repeat the same bad query. For broad topics, start generic, then narrow in a follow-up.

Examples:
  Good: "pytrends github"                 Bad: "pytrends Google Trends unofficial API 2024 rate limits DACH Germany"
  Good: "serpapi pricing"                 Bad: "SerpApi Google Trends API pricing free tier 2024"
  Good: "reddit trending api"             Bad: "Reddit trends API free keyword popularity rising topics 2024"

Action "read": extract full text from a specific URL.

Use topic to narrow: "news" for current events, "science" for papers/research. For general research (code, libraries, APIs, company info), omit topic — default engines cover these better than any filter. Top results include full page content.`,
      eager_input_streaming: true,
      input_schema: {
        type: 'object' as const,
        properties: {
          action: {
            type: 'string',
            enum: ['search', 'read'],
            description: 'Action to perform: "search" to search the web, "read" to extract content from a URL',
          },
          query: {
            type: 'string',
            description: 'Search query (required for action "search"). 2-4 high-signal terms; no year/country qualifiers; one angle per query. See tool description for examples.',
          },
          url: {
            type: 'string',
            description: 'URL to read content from (required for action "read")',
          },
          max_results: {
            type: 'number',
            description: 'Maximum number of search results (default: 5, max: 20). Only used with action "search"',
          },
          topic: {
            type: 'string',
            enum: ['general', 'news', 'finance', 'science'],
            description: 'Search topic category. Only used with action "search". Use "news" for current events, "science" for papers/research; omit for code/library/API queries (general engines outperform any filter there).',
          },
          time_range: {
            type: 'string',
            enum: ['day', 'week', 'month', 'year'],
            description: 'Filter results by recency. Only used with action "search"',
          },
        },
        required: ['action'],
      },
    },
    handler: async (input: WebSearchInput, agent: IAgent): Promise<string> => {
      const ctx = agent.toolContext;
      if (input.action === 'search') {
        if (!input.query) {
          throw new ToolSoftFailure('Error: "query" is required for action "search".', 'missing query');
        }
        try {
          let results = await provider.search(input.query, {
            maxResults: input.max_results,
            topic: input.topic,
            timeRange: input.time_range,
          }, ctx);
          // Read before the rerank: the provider notes it on the list it returned, not on a copy.
          const degraded = searchDegradation(results);
          // Rerank BEFORE enrichment: dropping low-relevance hits first
          // avoids fetching full pages for results we're about to discard.
          // No-op unless LYNOX_SEARCH_RERANK is enabled; falls through on
          // any failure so original results remain accessible. Pass the
          // agent's provider snapshot so reranking runs on the active provider
          // (Mistral included), not a hard-coded Anthropic env client.
          // Optional-chain getProviderConfig: full IAgents always have it; the
          // `?.` only tolerates bare/legacy test agents (snapshot → undefined →
          // reranker falls back to the global provider).
          const reranked = await rerankSearchResults(
            input.query,
            results,
            { signal: currentCallSignal() },
            agent.getProviderConfig?.(),
          );
          // The rerank ran a separate pool-key call inside this (already gated)
          // tool run — account its spend to the local session cap + the tenant
          // balance. No-op when reranking was skipped (no cost) or self-host.
          if (reranked.costUsd !== undefined) {
            // Charged to this run's cost ceiling too, like the agent's own helper calls.
            agent.chargeExternalCost?.(reranked.costUsd);
            debitInRunHelperCost(ctx.meteredHost, agent.sessionCounters, reranked.costUsd, 'fast');
          }
          // A rerank aborted at its timeout returned no reply to book. Its upper bound goes to
          // the session cap only — never to the tenant debit (aborted-call.ts).
          if (reranked.abortedCost) {
            // And to this run's ceiling, as a bound it counts but does not bill.
            agent.chargeExternalCapOnlyCost?.(reranked.abortedCost.upperBoundUsd);
            recordSessionCost(agent.sessionCounters, reranked.abortedCost.upperBoundUsd);
          }
          results = reranked.results;
          // A delegated session gets the results as the engine found them: the pages behind
          // them would be reads whose hosts no row named before they were sent.
          if (isOwnerPrincipal(agent.principal)) results = await enrichResults(results, ctx);
          // The addresses this search lists, as the provider gave them: a later read of exactly one of
          // them passes the origin check without a question (`readAddress`).
          agent.searchResultAddresses?.noteResults(input.query, results.map((r) => r.url));
          agent.allowedTargets?.noteListed(results.map((r) => r.url));
          const formatted = formatSearchResults(results);
          const note = degraded === undefined ? '' : degradedSearchNote(degraded) + '\n\n';
          if (results.length === 0) return note + formatted;
          const { wrapUntrustedData } = await import('../../core/data-boundary.js');
          const wrapped = note + wrapUntrustedData(formatted, 'web_search');
          return looksLikeApiSetupResearch(input.query, undefined)
            ? wrapped + '\n' + apiSetupReminder(agent)
            : wrapped;
        } catch (err: unknown) {
          // Returned, not thrown, so the agent reads it and adapts — unchanged.
          // Wrapped so the run ledger stops recording it as a success.
          const message = `Search failed: ${getErrorMessage(err)}`;
          throw new ToolSoftFailure(message, message.slice(0, 200));
        }
      }

      if (input.action === 'read') {
        if (!input.url) {
          throw new ToolSoftFailure('Error: "url" is required for action "read".', 'missing url');
        }
        try {
          // `currentCallTargetOrigin()` is set exactly when this call's address went through the origin
          // check (`sendTargetsWhenLatched` above declared it); `readHopsGuarded` says when that holds
          // its hops to the host.
          const onRedirect = crossHostRedirectGuard(input.url, readHopsGuarded(currentCallTargetOrigin()), delegatedRedirects(outwardReadRecorder(agent, 'web_research:redirect')));
          const result = await extractContent(input.url, undefined, ctx, onRedirect);
          // Answered with 2xx (`extractContent` throws otherwise): the page it was read from.
          if (!mayHoldVaultValue(agent, result.finalUrl)) agent.allowedTargets?.noteRead(result.finalUrl);
          const parts = [`# ${result.title}`, `Source: ${result.finalUrl}`, `Words: ${result.wordCount}`];
          if (result.truncated) parts.push('(Content truncated)');
          parts.push('', result.content);
          const { wrapUntrustedData } = await import('../../core/data-boundary.js');
          const wrapped = wrapUntrustedData(parts.join('\n'), 'web_page');
          return looksLikeApiSetupResearch(undefined, input.url)
            ? wrapped + '\n' + apiSetupReminder(agent)
            : wrapped;
        } catch (err: unknown) {
          // The single biggest source of the false green: ~35 of 63 reads in one
          // real thread 404'd on guessed repository paths, every one recorded as
          // a success. Payload to the agent is unchanged.
          const message = `Failed to read URL: ${getErrorMessage(err)}`;
          throw new ToolSoftFailure(message, message.slice(0, 200));
        }
      }

      // Residuum 3 of four (closing comment 2026-08-02): the three plain
      // `Error:` returns in this file were the same defect as the ones above —
      // a call that did nothing, booked as a success.
      //
      // `formatSearchResults`' 'No results found.' is deliberately NOT among
      // them: a search that ran and matched nothing is a RESULT, not a failure.
      // Booking it as an error would be this same bug pointing the other way,
      // and would make error_count useless in the opposite direction.
      throw new ToolSoftFailure('Error: action must be "search" or "read".', 'invalid action');
    },
  };
}
