/**
 * Judges one run of the fixed search probe: does web search still return useful results?
 *
 * Search can fail without an error. A sidecar whose engines are suspended but one still
 * answers, or a backend that hands back links with no host, keeps returning results; the
 * health check of the sidecar only asks whether it answers. This verdict looks at the results
 * themselves: the same tests for every provider, and for the sidecar also how many of its web
 * engines answered.
 *
 * `judgeSearchProbe` is pure: the caller runs the query and passes what came back.
 * `SearchProbeRunner` runs it on a timer and keeps the last verdict for the health body.
 */
import { FallbackSearchProvider, hashQuery, NON_WEB_ENGINES, SearchDailyLimitError } from './search-provider.js';
import type { SearchProvider, SearchResult, WebSearchEvent } from './search-provider.js';
import type { ToolContext } from '../../core/tool-context.js';
import type { SearchProbeState } from '../../contract/http.js';

/**
 * The provider the probe calls: the primary of a fallback pair, so an answer from the
 * secondary cannot hide that the configured backend fails; any other provider as it is.
 */
export function probeTarget(provider: SearchProvider): SearchProvider {
  return provider instanceof FallbackSearchProvider ? provider.primary : provider;
}

/**
 * The fixed probe query and the hosts an answer to it must reach. Constants, never caller input.
 * The expected site is not a wikipedia page, and a hit on it counts only when a web engine
 * brought it (see `judgeSearchProbe`): the sidecar runs wikipedia and wikidata engines next to
 * its web engines, and those answer whether web search works or not.
 */
export const SEARCH_PROBE_QUERY = 'Stadt Zürich offizielle Website';
export const SEARCH_PROBE_EXPECTED_HOSTS: readonly string[] = ['stadt-zuerich.ch'];

/** Hosts of search providers themselves: a hit there is the provider's own page, not an answer. */
const PROVIDER_HOSTS: readonly string[] = [
  'google.com', 'bing.com', 'brave.com', 'search.brave.com', 'duckduckgo.com', 'qwant.com', 'mojeek.com', 'startpage.com',
];

/** Fewer general web engines with hits than this reads as a sidecar running on its last engine. */
export const SEARCH_PROBE_MIN_WEB_ENGINES = 2;

export interface SearchProbeInput {
  results: readonly SearchResult[];
  /**
   * Hits per engine for the probe call, from a backend that names its engines (the SearXNG
   * sidecar). Absent for a backend that is one engine itself (Brave): there the expected host
   * among the results is the whole test.
   */
  engineHits?: Readonly<Record<string, number>> | undefined;
}

export type SearchProbeReason = 'no-results' | 'empty-host' | 'no-matching-hit' | 'single-engine';

export interface SearchProbeVerdict {
  status: 'ok' | 'degraded';
  reasons: SearchProbeReason[];
  results: number;
  matching: number;
  emptyHost: number;
  /** General web engines with hits; undefined when the backend names no engines. */
  webEngines: number | undefined;
}

/** True for a link that names no host, `http:///go/v1/...` among them, or does not parse at all. */
export function hasEmptyHost(url: string): boolean {
  // `new URL('http:///go/v1')` reads `go` as the host, so the raw form is checked first.
  if (/^[a-z][a-z0-9+.-]*:\/\/\//i.test(url.trim())) return true;
  try {
    return new URL(url).hostname === '';
  } catch {
    return true;
  }
}

function hostOf(url: string): string | undefined {
  try {
    // A fully qualified host may end in a dot (`stadt-zuerich.ch.`); it is the same host.
    return new URL(url).hostname.toLowerCase().replace(/\.$/, '');
  } catch {
    return undefined;
  }
}

/** The domain itself or a subdomain of it, never a host that only contains its name. */
function under(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

export function judgeSearchProbe(input: SearchProbeInput): SearchProbeVerdict {
  const reasons: SearchProbeReason[] = [];
  let matching = 0;
  let emptyHost = 0;
  for (const r of input.results) {
    if (hasEmptyHost(r.url)) { emptyHost++; continue; }
    const host = hostOf(r.url);
    if (host === undefined || PROVIDER_HOSTS.some((d) => under(host, d))) continue;
    // A hit a backend names engines for counts only when a web engine brought it: the sidecar's
    // wikidata engine can hand back a city's official website on its own.
    if (r.engines !== undefined && !r.engines.some((e) => !NON_WEB_ENGINES.has(e))) continue;
    if (SEARCH_PROBE_EXPECTED_HOSTS.some((d) => under(host, d))) matching++;
  }
  const webEngines = input.engineHits === undefined
    ? undefined
    : Object.entries(input.engineHits).filter(([name, hits]) => hits > 0 && !NON_WEB_ENGINES.has(name)).length;

  if (input.results.length === 0) reasons.push('no-results');
  if (emptyHost > 0) reasons.push('empty-host');
  if (input.results.length > 0 && matching === 0) reasons.push('no-matching-hit');
  if (webEngines !== undefined && webEngines < SEARCH_PROBE_MIN_WEB_ENGINES) reasons.push('single-engine');

  return {
    status: reasons.length === 0 ? 'ok' : 'degraded',
    reasons,
    results: input.results.length,
    matching,
    emptyHost,
    webEngines,
  };
}

export type { SearchProbeState };

/** How often the probe runs, and how far each run is moved at random so instances do not align. */
export const SEARCH_PROBE_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const SEARCH_PROBE_JITTER_MS = 30 * 60 * 1000;
/** The first run after boot: between this and twice this, so not in the boot itself and not on every instance at once. */
export const SEARCH_PROBE_FIRST_DELAY_MS = 2 * 60 * 1000;

export interface SearchProbeRunnerDeps {
  /** The provider configured as primary; called directly, so a fallback cannot hide its failure. */
  provider: SearchProvider;
  /**
   * Collects what the provider reports about its engines for the probe call. Given only for a
   * backend that names its engines (the SearXNG sidecar); without it the engine rule is off.
   */
  observeEngines?: ((run: () => Promise<SearchResult[]>) => Promise<ProbeObservation>) | undefined;
  ctx?: ToolContext | undefined;
  log?: ((line: string) => void) | undefined;
  random?: (() => number) | undefined;
  /**
   * Call the provider at most once per UTC day: for a key shared by many instances, whose daily
   * bound the probe spends like any search. A run later the same day keeps the last verdict.
   */
  oncePerUtcDay?: boolean | undefined;
  now?: (() => Date) | undefined;
}

/**
 * Runs the fixed probe on a timer and keeps the last verdict in memory. Nothing is written
 * anywhere but the log line; the health body reads `state()`.
 */
export class SearchProbeRunner {
  private _state: SearchProbeState = 'pending';
  private _timer: ReturnType<typeof setTimeout> | null = null;
  private _running = false;
  private _stopped = false;
  private _lastProbeDay: string | null = null;

  constructor(private readonly deps: SearchProbeRunnerDeps) {}

  state(): SearchProbeState {
    return this._state;
  }

  start(): void {
    if (this._timer !== null || this._stopped) return;
    const random = this.deps.random ?? Math.random;
    this._schedule(SEARCH_PROBE_FIRST_DELAY_MS + Math.round(random() * SEARCH_PROBE_FIRST_DELAY_MS));
  }

  stop(): void {
    this._stopped = true;
    if (this._timer !== null) clearTimeout(this._timer);
    this._timer = null;
  }

  /** One probe run. A run already in flight is not doubled. */
  async runOnce(): Promise<SearchProbeState> {
    if (this._running) return this._state;
    if (this.deps.oncePerUtcDay === true) {
      const today = (this.deps.now ?? (() => new Date()))().toISOString().slice(0, 10);
      if (this._lastProbeDay === today) return this._state;
      this._lastProbeDay = today;
    }
    this._running = true;
    const log = this.deps.log ?? ((line: string) => { process.stderr.write(`${line}\n`); });
    try {
      const call = () => this.deps.provider.search(SEARCH_PROBE_QUERY, { maxResults: 10 }, this.deps.ctx);
      const observed: ProbeObservation = this.deps.observeEngines
        ? await this.deps.observeEngines(call)
        : { results: await call(), engineHits: undefined, unresponsive: [] };
      const v = judgeSearchProbe({ results: observed.results, engineHits: observed.engineHits });
      this._state = v.status;
      const engines = v.webEngines === undefined ? '' : ` web_engines=${String(v.webEngines)} unresponsive=${String(observed.unresponsive.length)}`;
      log(`[lynox] search probe: ${v.status} provider=${this.deps.provider.name} results=${String(v.results)} matching=${String(v.matching)} empty_host=${String(v.emptyHost)}${engines}${v.reasons.length > 0 ? ` reasons=${v.reasons.join(',')}` : ''}`);
    } catch (err) {
      // A spent daily bound on a shared key is not a failing backend: the probe sent nothing, and
      // the monitor must not read the rest of the day as an outage. Only when the provider's last
      // call that went out answered: failed calls spend the bound too, and a bound spent on a
      // failing backend, or with no call seen since boot, stays degraded.
      if (err instanceof SearchDailyLimitError && err.lastCallOk === true) {
        this._state = 'limited';
        log(`[lynox] search probe: limited provider=${this.deps.provider.name}`);
        return this._state;
      }
      this._state = 'degraded';
      log(`[lynox] search probe: degraded provider=${this.deps.provider.name} error=${err instanceof Error ? err.name : 'error'}`);
    } finally {
      this._running = false;
    }
    return this._state;
  }

  private _schedule(delay: number): void {
    if (this._stopped) return;
    // run-group-starter: one timeout at a time, started from engine init outside any run; each
    // pass sends one fixed search query and keeps one word in memory, so it reaches no metered report.
    this._timer = setTimeout(() => {
      this._timer = null;
      const next = SEARCH_PROBE_INTERVAL_MS + Math.round(((this.deps.random ?? Math.random)() * 2 - 1) * SEARCH_PROBE_JITTER_MS);
      // run-group-starter: the next pass of the same timer, still outside any run; see above.
      void this.runOnce().finally(() => this._schedule(next));
    }, delay);
    this._timer.unref?.();
  }
}

/** What the provider reported about its engines for the probe call. */
export interface ProbeObservation {
  results: SearchResult[];
  /** Hits per engine; undefined when no report for the probe call came. */
  engineHits: Record<string, number> | undefined;
  /** Engines the backend named unresponsive; for the log line only. */
  unresponsive: string[];
}

/** The part of a diagnostics channel the observer needs. */
export interface ProbeEventChannel {
  subscribe(fn: (message: unknown) => void): void;
  unsubscribe(fn: (message: unknown) => void): unknown;
}

/**
 * Collects the engine report the provider publishes for the probe's own call. Matched by the
 * hash of the probe query, the same hash the provider publishes, so a search of a run at the
 * same moment is not counted.
 */
export function observeProbeEngines(ch: ProbeEventChannel): NonNullable<SearchProbeRunnerDeps['observeEngines']> {
  const probeHash = hashQuery(SEARCH_PROBE_QUERY);
  return async (run) => {
    let engineHits: Record<string, number> | undefined;
    let unresponsive: string[] = [];
    const listener = (message: unknown): void => {
      const e = message as Partial<WebSearchEvent> | null;
      if (e?.queryHash !== probeHash) return;
      if (e.engines !== undefined && typeof e.engines === 'object') engineHits = { ...e.engines };
      if (Array.isArray(e.unresponsiveEngines)) unresponsive = [...e.unresponsiveEngines];
    };
    ch.subscribe(listener);
    try {
      const results = await run();
      return { results, engineHits, unresponsive };
    } finally {
      ch.unsubscribe(listener);
    }
  };
}
