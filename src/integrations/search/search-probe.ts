/**
 * Judges one run of the fixed search probe: does web search still return useful results?
 *
 * Search can fail without an error. A sidecar whose engines are suspended but one still
 * answers, or a backend that hands back links with no host, keeps returning results; the
 * health check of the sidecar only asks whether it answers. This verdict looks at the results
 * themselves, the same way for every provider.
 *
 * `judgeSearchProbe` is pure: the caller runs the query and passes what came back.
 * `SearchProbeRunner` runs it on a timer and keeps the last verdict for the health body.
 */
import { createHash } from 'node:crypto';
import type { SearchProvider, SearchResult, WebSearchEvent } from './search-provider.js';
import type { ToolContext } from '../../core/tool-context.js';
import type { SearchProbeState } from '../../contract/http.js';

/** The fixed probe query and the hosts an answer to it must reach. Constants, never caller input. */
export const SEARCH_PROBE_QUERY = 'Zürich Wikipedia';
export const SEARCH_PROBE_EXPECTED_HOSTS: readonly string[] = ['wikipedia.org'];

/** Hosts of search providers themselves: a hit there is the provider's own page, not an answer. */
const PROVIDER_HOSTS: readonly string[] = [
  'google.com', 'bing.com', 'brave.com', 'search.brave.com', 'duckduckgo.com', 'qwant.com', 'mojeek.com', 'startpage.com',
];

/** More unresponsive engines than this reads as a sidecar running on its last engine. */
export const SEARCH_PROBE_MAX_UNRESPONSIVE = 1;

export interface SearchProbeInput {
  results: readonly SearchResult[];
  /** The provider configured as primary. */
  expectedProvider: string;
  /** The provider that answered; differs from the expected one when a fallback took over. */
  answeredProvider: string;
  /** Engines the backend reported as unresponsive; only a SearXNG backend reports them. */
  unresponsiveEngines?: readonly string[] | undefined;
}

export type SearchProbeReason = 'no-results' | 'empty-host' | 'no-matching-hit' | 'fallback' | 'engines-unresponsive';

export interface SearchProbeVerdict {
  status: 'ok' | 'degraded';
  reasons: SearchProbeReason[];
  results: number;
  matching: number;
  emptyHost: number;
  unresponsive: number;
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
    return new URL(url).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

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
    if (SEARCH_PROBE_EXPECTED_HOSTS.some((d) => under(host, d))) matching++;
  }
  const unresponsive = input.unresponsiveEngines?.length ?? 0;

  if (input.results.length === 0) reasons.push('no-results');
  if (emptyHost > 0) reasons.push('empty-host');
  if (input.results.length > 0 && matching === 0) reasons.push('no-matching-hit');
  if (input.answeredProvider !== input.expectedProvider) reasons.push('fallback');
  if (unresponsive > SEARCH_PROBE_MAX_UNRESPONSIVE) reasons.push('engines-unresponsive');

  return {
    status: reasons.length === 0 ? 'ok' : 'degraded',
    reasons,
    results: input.results.length,
    matching,
    emptyHost,
    unresponsive,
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
  /** The name the configured primary goes by. */
  expectedProvider: string;
  /** Collects the unresponsive engines the provider reports for one call (SearXNG only). */
  observeUnresponsive?: ((run: () => Promise<SearchResult[]>) => Promise<{ results: SearchResult[]; unresponsive: string[] }>) | undefined;
  ctx?: ToolContext | undefined;
  log?: ((line: string) => void) | undefined;
  random?: (() => number) | undefined;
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
    this._running = true;
    const log = this.deps.log ?? ((line: string) => { process.stderr.write(`${line}\n`); });
    try {
      const call = () => this.deps.provider.search(SEARCH_PROBE_QUERY, { maxResults: 10 }, this.deps.ctx);
      let results: SearchResult[];
      let unresponsive: string[] = [];
      if (this.deps.observeUnresponsive) {
        ({ results, unresponsive } = await this.deps.observeUnresponsive(call));
      } else {
        results = await call();
      }
      const v = judgeSearchProbe({
        results,
        expectedProvider: this.deps.expectedProvider,
        answeredProvider: this.deps.provider.name,
        unresponsiveEngines: unresponsive,
      });
      this._state = v.status;
      log(`[lynox] search probe: ${v.status} provider=${this.deps.provider.name} results=${String(v.results)} matching=${String(v.matching)} empty_host=${String(v.emptyHost)} unresponsive=${String(v.unresponsive)}${v.reasons.length > 0 ? ` reasons=${v.reasons.join(',')}` : ''}`);
    } catch (err) {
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

/** The part of a diagnostics channel the observer needs. */
export interface ProbeEventChannel {
  subscribe(fn: (message: unknown) => void): void;
  unsubscribe(fn: (message: unknown) => void): unknown;
}

/**
 * Collects the unresponsive engines the provider publishes for the probe's own call. Matched by
 * the hash of the probe query, so a search of a run at the same moment is not counted.
 */
export function observeProbeUnresponsive(ch: ProbeEventChannel): NonNullable<SearchProbeRunnerDeps['observeUnresponsive']> {
  const probeHash = createHash('sha256').update(SEARCH_PROBE_QUERY).digest('hex').slice(0, 16);
  return async (run) => {
    let unresponsive: string[] = [];
    const listener = (message: unknown): void => {
      const e = message as Partial<WebSearchEvent> | null;
      if (e?.queryHash === probeHash && Array.isArray(e.unresponsiveEngines)) unresponsive = [...e.unresponsiveEngines];
    };
    ch.subscribe(listener);
    try {
      const results = await run();
      return { results, unresponsive };
    } finally {
      ch.unsubscribe(listener);
    }
  };
}
