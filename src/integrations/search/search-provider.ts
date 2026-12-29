import { createHash } from 'node:crypto';
import { channels } from '../../core/observability.js';
import type { ToolContext } from '../../core/tool-context.js';
import { assertEgressAllowed } from './content-extractor.js';
import { isPrivateIP } from '../../core/network-guard.js';
import { currentCallSignal, joinCallSignal } from '../../core/call-connection.js';

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
  content?: string | undefined;
  publishedDate?: string | undefined;
  source?: string | undefined;
  /** The engines of a SearXNG backend that brought this hit; absent for a backend that names none. */
  engines?: string[] | undefined;
}

/**
 * Event shape emitted on `channels.webSearch` once per provider call.
 * Subscribers (e.g. engine-init.ts) can aggregate retrieval metrics.
 *
 * Privacy: the raw query is NEVER published — it can carry PII or
 * confidential business intent and Bugsink's strip list does not yet
 * cover a `query` field. We publish a short hash + length so subscribers
 * can group repeated queries and correlate without seeing content.
 */
export interface WebSearchEvent {
  provider: string;
  /** sha256(query).slice(0, 16) — stable, opaque, no plaintext. */
  queryHash: string;
  /** Length of the query in characters. Useful for "are users sending one-word vs sentence-length queries?" without leaking content. */
  queryLength: number;
  resultCount: number;
  /** Per-engine hit count. For DDG fallback, single synthetic key 'duckduckgo'. */
  engines: Record<string, number>;
  /** SearXNG-only: engines that failed to respond for this query. */
  unresponsiveEngines: string[];
  durationMs: number;
}

/** Stable, opaque, GDPR-safe identifier for query grouping. Truncated for compactness. */
export function hashQuery(query: string): string {
  return createHash('sha256').update(query).digest('hex').slice(0, 16);
}

/** Sentinel for results SearXNG returned without engine attribution. Picked to avoid colliding with any real engine module name. */
const ENGINE_UNATTRIBUTED = '<unattributed>';

/**
 * Engines of the search sidecar that are not general web search: their hits say nothing about
 * whether web search still works. `<unattributed>` is a hit no engine was named for.
 */
export const NON_WEB_ENGINES: ReadonlySet<string> = new Set(['wikipedia', 'wikidata', 'currency', ENGINE_UNATTRIBUTED]);

/**
 * A search whose web engines did not answer: at least one named itself unresponsive and at most
 * one brought hits, so the list can be one engine's guess at the query (a shared address the
 * other engines block leaves one engine whose hits may not match the query at all).
 */
export interface SearchDegradation {
  /** The web engines the backend named unresponsive for this query. */
  readonly unresponsive: readonly string[];
  /** The web engines that brought hits; empty or one. */
  readonly answering: readonly string[];
}

const degradations = new WeakMap<readonly SearchResult[], SearchDegradation>();

/** The degradation a provider noted for exactly this result list, or nothing. A copy of the list carries none. */
export function searchDegradation(results: readonly SearchResult[]): SearchDegradation | undefined {
  return degradations.get(results);
}

/** An engine name as it can be counted: a module name, nothing else. The names are counted, never printed. */
const ENGINE_NAME = /^[a-z0-9][a-z0-9 _.-]{0,39}$/i;

/**
 * The degradation of one SearXNG answer for a general search, from every hit it returned (not
 * only the ones kept) and the engines it named unresponsive. Names that are no plain module name
 * are left out. The names come from the backend, so the tool prints only their counts.
 */
export function judgeSearxngAnswer(hits: readonly { engine?: string | undefined; engines?: string[] | undefined }[], unresponsive: readonly unknown[]): SearchDegradation | undefined {
  const web = (name: unknown): name is string => typeof name === 'string' && !NON_WEB_ENGINES.has(name) && ENGINE_NAME.test(name);
  const down = [...new Set(unresponsive.filter(web))];
  if (down.length === 0) return undefined;
  const answering = [...new Set(hits.flatMap((r) => hitEngines(r)).filter(web))];
  return answering.length <= 1 ? { unresponsive: down, answering } : undefined;
}

export interface SearchOptions {
  maxResults?: number | undefined;
  topic?: 'general' | 'news' | 'finance' | 'science' | 'it' | undefined;
  timeRange?: 'day' | 'week' | 'month' | 'year' | undefined;
}

export interface SearchProvider {
  readonly name: string;
  // ctx threads the session's network policy so deny-all / allow-list also gates
  // the search QUERY (not just the downstream content fetch) — the query string
  // is agent-controllable and would otherwise be an exfil channel past the gate.
  search(query: string, opts?: SearchOptions, ctx?: ToolContext | undefined): Promise<SearchResult[]>;
}

// Tavily backend removed 2026-05-24 — the UI hadn't surfaced it since the
// IA-V2 hotfix, and keeping a dead env-var path (`TAVILY_API_KEY`) was
// misleading users into thinking a Tavily key would still enable search.
// SearXNG (sidecar or `SEARXNG_URL`) and the Brave Search API
// (`BRAVE_SEARCH_API_KEY`) are the full-quality backends; the DuckDuckGo
// HTML-scrape fallback below is the no-config honesty alternative.

// --- SearXNG ---

/** The engines that brought a SearXNG hit: all of a merged hit, else the one it names. */
function hitEngines(r: { engine?: string | undefined; engines?: string[] | undefined }): string[] {
  if (Array.isArray(r.engines) && r.engines.length > 0) return [...new Set(r.engines.filter((e): e is string => typeof e === 'string'))];
  return [r.engine ?? ENGINE_UNATTRIBUTED];
}

interface SearXNGResult {
  title: string;
  url: string;
  content: string;
  publishedDate?: string | undefined;
  engine?: string | undefined;
  /** Every engine that brought this URL; SearXNG merges the same URL from several engines into one hit. */
  engines?: string[] | undefined;
}

interface SearXNGResponse {
  results: SearXNGResult[];
  unresponsive_engines?: Array<[string, string]> | undefined;
}

/**
 * Why a SearXNG URL cannot serve as the search backend, or undefined when it can. Checked where
 * the URL is taken (boot, the settings check), so a URL every search would be refused for never
 * counts as configured: the engine falls back and the model is told so in its prompt.
 *
 * A literal private, loopback or reserved IP is refused here because `search` sends through
 * `assertEgressAllowed`, which refuses every such literal, whatever the policy (network-guard.ts,
 * `isPrivateIP` on the parsed hostname). The same parse and the same function, so the two cannot
 * disagree. A hostname is not resolved here or there: `http://searxng:8080` and
 * `http://localhost:8888`, the documented forms, work.
 */
/** Why a SearXNG URL cannot serve; `private-ip` is the one the settings page names on its own. */
export interface SearxngUrlProblem { code: 'invalid' | 'protocol' | 'metadata' | 'private-ip'; message: string }

export function searxngUrlProblem(url: string): SearxngUrlProblem | undefined {
  let parsed: URL;
  try { parsed = new URL(url); } catch { return { code: 'invalid', message: 'Invalid SearXNG URL' }; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { code: 'protocol', message: `Blocked: SearXNG URL must use http:// or https:// (got ${parsed.protocol})` };
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
  // Cloud metadata endpoints (link-local); named on their own, before the private-IP rule.
  if (hostname === '169.254.169.254' || hostname.startsWith('169.254.')) {
    return { code: 'metadata', message: 'Blocked: cloud metadata endpoint' };
  }
  if (isPrivateIP(hostname)) {
    // The hostname way reaches the same address; that is intended for a URL the operator
    // sets (env or the owner's settings), never the model.
    return {
      code: 'private-ip',
      message: `SearXNG URL ${parsed.origin} names the IP address ${hostname}, and lynox sends no search to a private, loopback or reserved IP written as a number. `
        + 'Name the host instead: http://localhost:<port> for a SearXNG on this machine, the service name for one in Docker Compose (http://searxng:8080), or a hostname for one on your network. '
        + 'If enforce_https is on, any host other than localhost needs https; if network_policy is allow-list, the host has to be on that list.',
    };
  }
  return undefined;
}

/** The URL a search sends to: one place, so the boot's policy check reads what a search sends. */
function searxngSearchUrl(baseUrl: string, params: URLSearchParams): string {
  return `${baseUrl.replace(/\/+$/, '')}/search?${params.toString()}`;
}

/**
 * Why every search to this SearXNG URL would be refused under `ctx`'s egress settings
 * (`enforce_https`, `network_policy`), or undefined when a search would go out. The request
 * host policy reads the host and scheme only, so one search URL answers for all.
 * `searxngUrlProblem` comes first: this assumes a URL that parses.
 */
export function searxngPolicyRefusal(baseUrl: string, ctx: ToolContext | undefined): PolicyRefusal | undefined {
  return policyRefusal(searxngSearchUrl(baseUrl, new URLSearchParams({ q: 'lynox', format: 'json' })), ctx);
}

/**
 * Which egress rule refuses a search, for the settings page to name its way out:
 * `https` (enforce_https, http to a host other than localhost), `deny` (network_policy deny-all),
 * `allowlist` (the host not on the allow-list), `policy` for any other refusal. Read in the order
 * `assertHostPolicy` checks them; `message` is its own refusal.
 */
export interface PolicyRefusal { rule: 'https' | 'deny' | 'allowlist' | 'policy'; message: string }

/** The code a SearXNG refused by policy is reported with: \`policy-<rule>\`, or \`policy\` for no named rule. */
export function policyRefusalCode(refusal: PolicyRefusal): string {
  return refusal.rule === 'policy' ? 'policy' : `policy-${refusal.rule}`;
}

function policyRefusal(url: string, ctx: ToolContext | undefined): PolicyRefusal | undefined {
  try {
    assertEgressAllowed(url, ctx);
    return undefined;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const parsed = new URL(url);
    const host = parsed.hostname.replace(/^\[|\]$/g, '');
    const rule = ctx?.enforceHttps === true && parsed.protocol === 'http:' && host !== 'localhost' && host !== '127.0.0.1' && host !== '::1' ? 'https'
      : ctx?.networkPolicy === 'deny-all' ? 'deny'
        : ctx?.networkPolicy === 'allow-list' ? 'allowlist'
          : 'policy';
    return { rule, message };
  }
}

/** The URL a fallback search sends to: one place, so the policy check reads what a search sends. */
function duckDuckGoSearchUrl(query: string): string {
  return `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
}

/**
 * Why every DuckDuckGo fallback search would be refused under `ctx`'s egress settings right now,
 * or undefined when a search would go out. The fallback stays registered under such a policy (each
 * call refused with the reason); this lets the prompt say so instead of pointing at SearXNG.
 * Read per call: it follows a policy changed at runtime.
 */
export function duckDuckGoPolicyRefusal(ctx: ToolContext | undefined): PolicyRefusal | undefined {
  return policyRefusal(duckDuckGoSearchUrl('lynox'), ctx);
}

function validateSearxngUrl(url: string): void {
  const problem = searxngUrlProblem(url);
  if (problem !== undefined) throw new Error(problem.message);
}

export class SearXNGProvider implements SearchProvider {
  readonly name = 'searxng';
  /** The SearXNG base URL, as configured: the prompt reads it against the network settings of the moment. */
  constructor(readonly baseUrl: string) {
    validateSearxngUrl(baseUrl);
  }

  async search(query: string, opts?: SearchOptions, ctx?: ToolContext | undefined): Promise<SearchResult[]> {
    const start = Date.now();
    const maxResults = Math.min(opts?.maxResults ?? 5, 20);
    const params = new URLSearchParams({
      q: query,
      format: 'json',
      pageno: '1',
    });
    if (opts?.maxResults) params.set('number_of_results', String(maxResults));
    if (opts?.timeRange) params.set('time_range', opts.timeRange);
    // Intentionally NO mapping for topic "it" or "general". Verified
    // empirically against the lynox SearXNG config: forcing categories=it
    // narrows queries to code-index engines (github/npm/pypi/stackoverflow)
    // that lack full-text web indices, so research queries like "pytrends
    // rate limits" return 0 results. Same query without the filter returns
    // spot-on pypi.org/github hits via DuckDuckGo. Under default SearXNG
    // settings, categories=it also pulls MDN/Docker Hub that pollute
    // general-intent queries. Let general engines handle IT topics.
    const categoryMap: Record<string, string> = {
      news: 'news',
      science: 'science',
    };
    if (opts?.topic && categoryMap[opts.topic]) {
      params.set('categories', categoryMap[opts.topic]!);
    }

    const url = searxngSearchUrl(this.baseUrl, params);
    assertEgressAllowed(url, ctx);
    // Bound the request — a hung SearXNG socket would otherwise stall the run
    // indefinitely (Node fetch has no default timeout). Matches the DDG fallback
    // and health-check paths, which already set a signal.
    const response = await fetch(url, {
      headers: { Accept: 'application/json' },
      signal: joinCallSignal(AbortSignal.timeout(10_000)),
    });

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(`SearXNG API error ${response.status}: ${text}`);
    }

    const data = await response.json() as SearXNGResponse;
    const sliced = data.results.slice(0, maxResults);
    const results = sliced.map((r): SearchResult => ({
      title: r.title,
      url: r.url,
      snippet: r.content,
      publishedDate: r.publishedDate ?? undefined,
      source: 'searxng',
      engines: hitEngines(r),
    }));

    const unresponsive = (data.unresponsive_engines ?? [])
      .map(e => Array.isArray(e) ? e[0] : String(e));
    // The judge gets the entries as they came: a `null` or a number turned into text would count.
    const named = (data.unresponsive_engines ?? []).map((e: unknown) => Array.isArray(e) ? e[0] as unknown : e);
    // Only a general search: a category has few engines by design (news, science), so one of
    // them answering is no sign of a blocked search.
    if (params.get('categories') === null) {
      const degraded = judgeSearxngAnswer(data.results, named);
      if (degraded !== undefined) degradations.set(results, degraded);
    }

    if (channels.webSearch.hasSubscribers) {
      const engineHits: Record<string, number> = {};
      for (const r of sliced) {
        for (const name of hitEngines(r)) engineHits[name] = (engineHits[name] ?? 0) + 1;
      }
      const event: WebSearchEvent = {
        provider: this.name,
        queryHash: hashQuery(query),
        queryLength: query.length,
        resultCount: results.length,
        engines: engineHits,
        unresponsiveEngines: unresponsive,
        durationMs: Date.now() - start,
      };
      channels.webSearch.publish(event);
    }

    return results;
  }

  /** Check if the SearXNG instance is reachable. */
  async healthCheck(): Promise<boolean> {
    try {
      const response = await fetch(`${this.baseUrl.replace(/\/+$/, '')}/healthz`, {
        signal: AbortSignal.timeout(3000),
      });
      return response.ok;
    } catch {
      return false;
    }
  }
}

// --- DuckDuckGo HTML-scrape fallback ---

/**
 * Best-effort fallback provider that scrapes the DuckDuckGo HTML SERP at
 * https://html.duckduckgo.com/html?q=…. Used ONLY when SearXNG isn't
 * configured — fixes the silent-fabrication failure mode where
 * `web_research` was unregistered and the agent invented citations from
 * training data instead of telling the user search wasn't wired up.
 *
 * Limitations vs. SearXNG — operator should treat as best-effort:
 *  - No JSON API: parses HTML, so DDG layout changes break it.
 *  - Rate-limited / occasionally CAPTCHA-walled when called at volume.
 *  - No `time_range` (DDG HTML SERP doesn't expose the filter cleanly).
 *  - No topic categories — every query goes against the general SERP.
 *
 * The agent gets a `WEB_SEARCH_FALLBACK_PROMPT_SUFFIX` so it knows results
 * are best-effort and surfaces the upgrade path (SearXNG) to the user
 * when high-stakes research comes up.
 */
export class DuckDuckGoProvider implements SearchProvider {
  readonly name = 'duckduckgo-fallback';

  async search(query: string, opts?: SearchOptions, ctx?: ToolContext | undefined): Promise<SearchResult[]> {
    const start = Date.now();
    const maxResults = Math.min(opts?.maxResults ?? 5, 10);
    const url = duckDuckGoSearchUrl(query);
    assertEgressAllowed(url, ctx);
    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          // DDG HTML SERP is sensitive to default fetch UA — many bot-style
          // UAs get an empty body. A standard browser UA is the minimum the
          // endpoint accepts; treat this as part of the "best-effort"
          // contract documented above.
          'User-Agent': 'Mozilla/5.0 (compatible; lynox/1.0; +https://lynox.ai)',
          'Accept': 'text/html',
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: `q=${encodeURIComponent(query)}`,
        signal: joinCallSignal(AbortSignal.timeout(10_000)),
      });
    } catch (err) {
      throw new Error(`DuckDuckGo fetch failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    if (!response.ok) {
      throw new Error(`DuckDuckGo HTML SERP error ${response.status}`);
    }
    const html = await response.text();
    const { titles, urls, snippets } = parseDdgHtml(html, maxResults);
    const results: SearchResult[] = [];
    for (let i = 0; i < urls.length; i++) {
      const u = urls[i];
      const t = titles[i];
      if (!u || !t) continue;
      results.push({
        title: t,
        url: u,
        snippet: snippets[i] ?? '',
        source: 'duckduckgo-fallback',
      });
    }

    if (channels.webSearch.hasSubscribers) {
      const event: WebSearchEvent = {
        provider: this.name,
        queryHash: hashQuery(query),
        queryLength: query.length,
        resultCount: results.length,
        engines: results.length > 0 ? { duckduckgo: results.length } : {},
        unresponsiveEngines: [],
        durationMs: Date.now() - start,
      };
      channels.webSearch.publish(event);
    }

    return results;
  }
}

/**
 * Parse a DuckDuckGo HTML SERP into parallel title/url/snippet arrays.
 * Split out so the regex layout can be unit-tested without spinning up a
 * live HTTP fetch. The DDG layout has been stable for years, but treat it
 * as brittle — if a future DDG change breaks the parse, the provider
 * returns [] and the agent surfaces "no results" honestly rather than
 * fabricating.
 */
export function parseDdgHtml(
  html: string,
  maxResults: number,
): { titles: string[]; urls: string[]; snippets: string[] } {
  // Pair links with their snippets POSITIONALLY across the page in document
  // order — when a sponsored-ad link is filtered out (returns null from
  // unwrapDdgRedirect), the matching snippet at the same DDG-page index
  // MUST also be skipped. Earlier impl pushed snippets in their own loop
  // bounded only by `>= urls.length`, which silently mis-aligned snippets
  // to the wrong results whenever an ad slot was dropped.
  const linkPattern = /<a[^>]*class="[^"]*\bresult__a\b[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
  const snippetPattern = /<a[^>]*class="[^"]*\bresult__snippet\b[^"]*"[^>]*>([\s\S]*?)<\/a>/g;
  const titles: string[] = [];
  const urls: string[] = [];
  const snippets: string[] = [];
  const linkMatches = [...html.matchAll(linkPattern)];
  const snippetMatches = [...html.matchAll(snippetPattern)];
  for (let i = 0; i < linkMatches.length; i++) {
    if (urls.length >= maxResults) break;
    const linkMatch = linkMatches[i]!;
    const rawUrl = linkMatch[1] ?? '';
    const title = stripHtml(linkMatch[2] ?? '').trim();
    const cleanedUrl = unwrapDdgRedirect(rawUrl);
    if (!cleanedUrl || !title) continue;
    urls.push(cleanedUrl);
    titles.push(title);
    // Snippet at the same page-index — empty string when DDG omitted one
    // for this result, so the consumer can index-align titles/urls/snippets.
    const snippetMatch = snippetMatches[i];
    snippets.push(snippetMatch ? stripHtml(snippetMatch[1] ?? '').trim() : '');
  }
  return { titles, urls, snippets };
}

/** Strip HTML tags + decode the most common HTML entities. Keeps the impl
 *  small (no DOM dep) — sufficient for the DDG SERP which uses a tight
 *  vocabulary of entities (&amp;, &quot;, &#39;, &lt;, &gt;). */
function stripHtml(s: string): string {
  return s
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ');
}

/** DDG wraps result URLs in a redirect (/l/?kh=-1&uddg=<encoded-url>)
 *  to track clicks. Unwrap so the agent gets the canonical target URL.
 *  Also drops sponsored-ad results (`y.js?ad_domain=…&ad_provider=…`) so
 *  the agent doesn't get Amazon / Udemy spam in research output. Returns
 *  null when the input doesn't parse as http/https — the agent must
 *  never see a relative or javascript-scheme URL. */
function unwrapDdgRedirect(href: string): string | null {
  let target = href;
  // Relative redirect form: //duckduckgo.com/l/?uddg=…
  if (target.startsWith('//')) target = `https:${target}`;
  if (target.startsWith('/')) target = `https://duckduckgo.com${target}`;
  try {
    const parsed = new URL(target);
    // Drop sponsored-ad results: DDG renders ads as duckduckgo.com/y.js
    // with `ad_domain` / `ad_provider` query params. They poison research
    // because the URL still resolves but lands on Amazon/Udemy/etc., not
    // the page the user thought they were getting.
    if (parsed.hostname === 'duckduckgo.com' && parsed.pathname === '/y.js') {
      return null;
    }
    // Only unwrap the /l/ redirect when it's on DDG's own host. A bare
    // pathname-suffix match would silently follow `https://evil.example.com/foo/l/?uddg=…`
    // and hand the agent whatever attacker-controlled `uddg` payload says.
    if (parsed.hostname === 'duckduckgo.com'
        && (parsed.pathname === '/l/' || parsed.pathname.endsWith('/l/'))) {
      const inner = parsed.searchParams.get('uddg');
      if (inner) target = inner;
    }
    const final = new URL(target);
    if (final.protocol !== 'http:' && final.protocol !== 'https:') return null;
    return final.toString();
  } catch {
    return null;
  }
}

// --- Brave Search API ---

const BRAVE_SEARCH_ENDPOINT = 'https://api.search.brave.com/res/v1/web/search';
/** Upper bound for the extra snippets kept per result, in characters. */
const BRAVE_EXTRA_SNIPPETS_MAX = 1_500;
const BRAVE_FRESHNESS: Readonly<Record<NonNullable<SearchOptions['timeRange']>, string>> = {
  day: 'pd', week: 'pw', month: 'pm', year: 'py',
};

export interface BraveSearchOptions {
  /** Two-letter country code, e.g. `CH`. Anything else is dropped. */
  country?: string | undefined;
  /** Short language code, e.g. `de` or `pt-br`. Anything else is dropped. */
  searchLang?: string | undefined;
  safesearch?: 'off' | 'moderate' | 'strict' | undefined;
  /**
   * A daily bound on searches, set when the key is shared by many instances (lynox's managed
   * key). A search past it is not sent; it fails, and the search falls back to the provider
   * behind Brave.
   */
  quota?: { take(): 'ok' | 'limit' | 'unavailable' } | undefined;
}

/** The URL a Brave search sends to. The key travels in a header, never here. */
function braveSearchUrl(params: URLSearchParams): string {
  return `${BRAVE_SEARCH_ENDPOINT}?${params.toString()}`;
}

/**
 * Why every Brave search would be refused under `ctx`'s egress settings, or undefined when a
 * search would go out. Host and scheme decide, so one URL answers for all queries.
 */
export function bravePolicyRefusal(ctx: ToolContext | undefined): PolicyRefusal | undefined {
  return policyRefusal(braveSearchUrl(new URLSearchParams({ q: 'lynox' })), ctx);
}

function normalizeCountry(country: string | undefined): string | undefined {
  if (country === undefined) return undefined;
  const c = country.trim();
  return /^[A-Za-z]{2}$/.test(c) ? c.toUpperCase() : undefined;
}

function normalizeSearchLang(lang: string | undefined): string | undefined {
  if (lang === undefined) return undefined;
  const l = lang.trim().toLowerCase();
  return /^[a-z]{2}(-[a-z]{2,4})?$/.test(l) ? l : undefined;
}

/** A Brave error code from an error body, when it has the expected short form; never free text. */
function braveErrorCode(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  const error = (body as Record<string, unknown>)['error'];
  if (typeof error !== 'object' || error === null) return undefined;
  const code = (error as Record<string, unknown>)['code'];
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : undefined;
}

function stringField(o: Record<string, unknown>, key: string): string | undefined {
  const v = o[key];
  return typeof v === 'string' ? v : undefined;
}

function isHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/** One Brave web result as a `SearchResult`, or null when it carries no usable http(s) URL. */
function mapBraveResult(raw: unknown): SearchResult | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const url = stringField(r, 'url');
  if (url === undefined || !isHttpUrl(url)) return null;
  const extras = Array.isArray(r['extra_snippets'])
    ? (r['extra_snippets'] as unknown[]).filter((s): s is string => typeof s === 'string').map((s) => stripHtml(s).trim()).filter((s) => s.length > 0)
    : [];
  // Extra snippets go into `snippet`, not `content`: the search tool fetches the full page only
  // for results without `content`.
  const description = stripHtml(stringField(r, 'description') ?? '').trim();
  // One line: the tool prints the snippet on an indented line of its own.
  const extra = extras.length > 0 ? extras.join(' | ').slice(0, BRAVE_EXTRA_SNIPPETS_MAX) : '';
  return {
    title: stripHtml(stringField(r, 'title') ?? '').trim(),
    url,
    snippet: extra === '' ? description : description === '' ? extra : `${description} | ${extra}`,
    publishedDate: stringField(r, 'page_age') ?? undefined,
    source: 'brave',
  };
}

/**
 * The instance's daily bound on a shared Brave key is spent: no call went out. Its own class so
 * the search probe can tell a spent bound from a backend that fails (`SearchProbeRunner`).
 * `lastCallOk` says how the provider's last call that went out ended: failed calls count against
 * the bound too, so a bound spent on a failing backend must not read as a quiet day.
 */
export class SearchDailyLimitError extends Error {
  constructor(readonly lastCallOk: boolean | undefined) {
    super('Brave Search daily limit for this instance reached');
    this.name = 'SearchDailyLimitError';
  }
}

/**
 * Web search over the Brave Search API. The key is sent only in the `X-Subscription-Token`
 * header; it is never part of the URL, an error message or a published event.
 */
export class BraveSearchProvider implements SearchProvider {
  readonly name = 'brave';
  readonly #apiKey: string;
  readonly #country: string | undefined;
  readonly #searchLang: string | undefined;
  readonly #safesearch: 'off' | 'moderate' | 'strict';
  readonly #quota: { take(): 'ok' | 'limit' | 'unavailable' } | undefined;
  /** How the last call that went out ended; undefined before the first one of this process. */
  #lastCallOk: boolean | undefined;

  constructor(apiKey: string, opts?: BraveSearchOptions) {
    const key = apiKey.trim();
    // A header value with control characters makes fetch throw with the value in its message.
    if (key.length === 0 || !/^[\x21-\x7e]+$/.test(key)) {
      throw new Error('Brave Search API key is empty or contains invalid characters');
    }
    this.#apiKey = key;
    this.#country = normalizeCountry(opts?.country);
    this.#searchLang = normalizeSearchLang(opts?.searchLang);
    this.#safesearch = opts?.safesearch ?? 'strict';
    this.#quota = opts?.quota;
  }

  async search(query: string, opts?: SearchOptions, ctx?: ToolContext | undefined): Promise<SearchResult[]> {
    const start = Date.now();
    const maxResults = Math.min(Math.max(opts?.maxResults ?? 5, 1), 20);
    const params = new URLSearchParams({
      q: query,
      count: String(maxResults),
      extra_snippets: 'true',
      text_decorations: 'false',
      safesearch: this.#safesearch,
    });
    if (this.#country !== undefined) params.set('country', this.#country);
    if (this.#searchLang !== undefined) params.set('search_lang', this.#searchLang);
    if (opts?.timeRange !== undefined) params.set('freshness', BRAVE_FRESHNESS[opts.timeRange]);
    // `topic` is not mapped: the web endpoint has no category filter, and news is a separate endpoint.

    const url = braveSearchUrl(params);
    assertEgressAllowed(url, ctx);
    const quota = this.#quota?.take() ?? 'ok';
    if (quota === 'limit') throw new SearchDailyLimitError(this.#lastCallOk);
    if (quota === 'unavailable') throw new Error('Brave Search count for this instance unavailable');
    // Failed until it has an answer: any throw below leaves it false.
    this.#lastCallOk = false;
    let response: Response;
    try {
      response = await fetch(url, {
        headers: { Accept: 'application/json', 'X-Subscription-Token': this.#apiKey },
        signal: joinCallSignal(AbortSignal.timeout(10_000)),
      });
    } catch (err) {
      throw new Error(`Brave Search request failed: ${this.#scrub(err instanceof Error ? err.message : String(err))}`);
    }

    if (!response.ok) {
      const body: unknown = await response.json().catch(() => undefined);
      const code = braveErrorCode(body);
      throw new Error(`Brave Search API error ${response.status}${code === undefined ? '' : ` (${code})`}`);
    }

    const data: unknown = await response.json();
    const web = typeof data === 'object' && data !== null ? (data as Record<string, unknown>)['web'] : undefined;
    const rawResults = typeof web === 'object' && web !== null ? (web as Record<string, unknown>)['results'] : undefined;
    const results: SearchResult[] = [];
    if (Array.isArray(rawResults)) {
      for (const raw of rawResults as unknown[]) {
        if (results.length >= maxResults) break;
        const mapped = mapBraveResult(raw);
        if (mapped !== null) results.push(mapped);
      }
    }

    if (channels.webSearch.hasSubscribers) {
      const event: WebSearchEvent = {
        provider: this.name,
        queryHash: hashQuery(query),
        queryLength: query.length,
        resultCount: results.length,
        engines: results.length > 0 ? { brave: results.length } : {},
        unresponsiveEngines: [],
        durationMs: Date.now() - start,
      };
      channels.webSearch.publish(event);
    }

    this.#lastCallOk = true;
    return results;
  }

  /** Defence in depth: no message leaves this provider with the key in it. */
  #scrub(message: string): string {
    return message.split(this.#apiKey).join('[redacted]');
  }
}

// --- Fallback chain ---

/**
 * Searches `primary`; when it throws, and only then, searches `secondary`. An empty result list
 * from `primary` is an answer and is returned as is. Without a secondary the error is rethrown,
 * so a failed search is reported as failed. Each provider publishes its own `WebSearchEvent`.
 */
export class FallbackSearchProvider implements SearchProvider {
  readonly name: string;
  #primaryFailing = false;

  constructor(readonly primary: SearchProvider, readonly secondary: SearchProvider | null) {
    this.name = primary.name;
  }

  /**
   * True while the last primary call threw (a stopped run does not count), false once it
   * answers again. A key or a country the API rejects fails every call; the prompt reads this
   * so it describes the provider that actually answers.
   */
  get primaryFailing(): boolean { return this.#primaryFailing; }

  async search(query: string, opts?: SearchOptions, ctx?: ToolContext | undefined): Promise<SearchResult[]> {
    let results: SearchResult[];
    try {
      results = await this.primary.search(query, opts, ctx);
    } catch (err) {
      // A stopped run stops here: the secondary would be aborted by the same signal.
      if (currentCallSignal()?.aborted === true) throw err;
      this.#primaryFailing = true;
      if (this.secondary === null) throw err;
      // The provider's own message (status and error code); never the query.
      const reason = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[lynox] ${this.primary.name} search failed (${reason.slice(0, 200)}), using ${this.secondary.name}\n`);
      return this.secondary.search(query, opts, ctx);
    }
    this.#primaryFailing = false;
    return results;
  }
}

// --- Factory ---

export type SearchProviderType = 'searxng' | 'duckduckgo-fallback' | 'brave';

export function createSearchProvider(type: SearchProviderType, apiKeyOrUrl: string): SearchProvider {
  switch (type) {
    case 'searxng': return new SearXNGProvider(apiKeyOrUrl);
    case 'duckduckgo-fallback': return new DuckDuckGoProvider();
    case 'brave': return new BraveSearchProvider(apiKeyOrUrl);
  }
}
