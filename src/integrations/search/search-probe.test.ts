import { describe, it, expect, vi, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import {
	hasEmptyHost, judgeSearchProbe, observeProbeUnresponsive, SearchProbeRunner,
	SEARCH_PROBE_FIRST_DELAY_MS, SEARCH_PROBE_INTERVAL_MS, SEARCH_PROBE_JITTER_MS, SEARCH_PROBE_MAX_UNRESPONSIVE, SEARCH_PROBE_QUERY,
} from './search-probe.js';
import type { SearchProbeRunnerDeps } from './search-probe.js';
import type { SearchProvider, SearchResult } from './search-provider.js';
import { SearXNGProvider } from './search-provider.js';
import { channels } from '../../core/observability.js';

const hit = (url: string): SearchResult => ({ title: 't', url, snippet: 's' });
const answer = [hit('https://de.wikipedia.org/wiki/Z%C3%BCrich'), hit('https://www.stadt-zuerich.ch/')];

describe('the search probe verdict', () => {
	it('is ok when a hit reaches the expected site and every link has a host', () => {
		const v = judgeSearchProbe({ results: answer, expectedProvider: 'brave', answeredProvider: 'brave' });
		expect(v).toEqual({ status: 'ok', reasons: [], results: 2, matching: 1, emptyHost: 0, unresponsive: 0 });
	});

	it('is degraded when nothing came back', () => {
		const v = judgeSearchProbe({ results: [], expectedProvider: 'searxng', answeredProvider: 'searxng' });
		expect(v.status).toBe('degraded');
		expect(v.reasons).toEqual(['no-results']);
	});

	it('is degraded when a link names no host, even next to a good hit', () => {
		const v = judgeSearchProbe({ results: [...answer, hit('http:///go/v1/abc')], expectedProvider: 'searxng', answeredProvider: 'searxng' });
		expect(v.status).toBe('degraded');
		expect(v.reasons).toEqual(['empty-host']);
		expect(v.emptyHost).toBe(1);
	});

	it('is degraded when results come back but none reaches the expected site', () => {
		const junk = [hit('https://www.google.com/'), hit('https://example-unrelated.test/page')];
		const v = judgeSearchProbe({ results: junk, expectedProvider: 'searxng', answeredProvider: 'searxng' });
		expect(v.status).toBe('degraded');
		expect(v.reasons).toEqual(['no-matching-hit']);
		expect(v.matching).toBe(0);
	});

	it('does not count a look-alike host as the expected site', () => {
		const v = judgeSearchProbe({ results: [hit('https://wikipedia.org.example.test/'), hit('https://notwikipedia.org/')], expectedProvider: 'brave', answeredProvider: 'brave' });
		expect(v.reasons).toEqual(['no-matching-hit']);
	});

	it('is degraded when a fallback answered in place of the configured provider', () => {
		const v = judgeSearchProbe({ results: answer, expectedProvider: 'brave', answeredProvider: 'searxng' });
		expect(v.status).toBe('degraded');
		expect(v.reasons).toEqual(['fallback']);
	});

	it('is degraded when the backend runs on its last engine', () => {
		const v = judgeSearchProbe({ results: answer, expectedProvider: 'searxng', answeredProvider: 'searxng', unresponsiveEngines: ['brave', 'duckduckgo', 'mojeek', 'qwant'] });
		expect(v.status).toBe('degraded');
		expect(v.reasons).toEqual(['engines-unresponsive']);
		expect(v.unresponsive).toBe(4);
	});

	it('stays ok with as many unresponsive engines as it allows, and turns at one more', () => {
		const allowed = Array.from({ length: SEARCH_PROBE_MAX_UNRESPONSIVE }, (_, i) => `e${i}`);
		expect(judgeSearchProbe({ results: answer, expectedProvider: 'searxng', answeredProvider: 'searxng', unresponsiveEngines: allowed }).status).toBe('ok');
		expect(judgeSearchProbe({ results: answer, expectedProvider: 'searxng', answeredProvider: 'searxng', unresponsiveEngines: [...allowed, 'x'] }).status).toBe('degraded');
	});
});

describe('a link without a host', () => {
	it('is the raw triple-slash form, which a URL parser would read with a host', () => {
		expect(hasEmptyHost('http:///go/v1/abc')).toBe(true);
		expect(hasEmptyHost('https:///x')).toBe(true);
	});

	it('is a link that does not parse', () => {
		expect(hasEmptyHost('not a url')).toBe(true);
	});

	it('is not a normal link', () => {
		expect(hasEmptyHost('https://de.wikipedia.org/wiki/Z%C3%BCrich')).toBe(false);
	});
});

describe('the timed search probe', () => {
	const provider = (name: string, impl: () => Promise<SearchResult[]>): SearchProvider => ({ name, search: vi.fn(impl) });

	afterEach(() => { vi.useRealTimers(); });

	it('reports pending before its first run, and the verdict after it', async () => {
		const p = provider('searxng', async () => answer);
		const lines: string[] = [];
		const runner = new SearchProbeRunner({ provider: p, expectedProvider: 'searxng', log: (l) => lines.push(l) });
		expect(runner.state()).toBe('pending');
		expect(await runner.runOnce()).toBe('ok');
		expect(runner.state()).toBe('ok');
		expect(p.search).toHaveBeenCalledWith(SEARCH_PROBE_QUERY, { maxResults: 10 }, undefined);
		expect(lines).toEqual(['[lynox] search probe: ok provider=searxng results=2 matching=1 empty_host=0 unresponsive=0']);
	});

	it('turns degraded on junk results and says why in its log line, without a query or a host', async () => {
		const junk = [hit('http:///go/v1/abc'), hit('https://unrelated.example.test/')];
		const lines: string[] = [];
		const runner = new SearchProbeRunner({ provider: provider('searxng', async () => junk), expectedProvider: 'searxng', log: (l) => lines.push(l) });
		expect(await runner.runOnce()).toBe('degraded');
		expect(lines[0]).toBe('[lynox] search probe: degraded provider=searxng results=2 matching=0 empty_host=1 unresponsive=0 reasons=empty-host,no-matching-hit');
		expect(lines[0]).not.toContain('unrelated.example.test');
		expect(lines[0]).not.toContain('Zürich');
	});

	it('turns degraded when the provider throws, and logs only the error kind', async () => {
		const lines: string[] = [];
		const runner = new SearchProbeRunner({ provider: provider('brave', async () => { throw new TypeError('secret detail'); }), expectedProvider: 'brave', log: (l) => lines.push(l) });
		expect(await runner.runOnce()).toBe('degraded');
		expect(lines).toEqual(['[lynox] search probe: degraded provider=brave error=TypeError']);
	});

	it('turns degraded when the backend reports its engines unresponsive for the probe call', async () => {
		const observe: NonNullable<SearchProbeRunnerDeps['observeUnresponsive']> = async (run) => ({ results: await run(), unresponsive: ['brave', 'duckduckgo'] });
		const runner = new SearchProbeRunner({ provider: provider('searxng', async () => answer), expectedProvider: 'searxng', observeUnresponsive: observe, log: () => {} });
		expect(await runner.runOnce()).toBe('degraded');
	});

	it('turns degraded when the provider that answers is not the one configured', async () => {
		const runner = new SearchProbeRunner({ provider: provider('duckduckgo', async () => answer), expectedProvider: 'brave', log: () => {} });
		expect(await runner.runOnce()).toBe('degraded');
	});

	it('recovers to ok on the next good run', async () => {
		let good = false;
		const runner = new SearchProbeRunner({ provider: provider('searxng', async () => (good ? answer : [])), expectedProvider: 'searxng', log: () => {} });
		expect(await runner.runOnce()).toBe('degraded');
		good = true;
		expect(await runner.runOnce()).toBe('ok');
	});

	it('runs first a few minutes after start, then on its interval, and not after stop', async () => {
		vi.useFakeTimers();
		const p = provider('searxng', async () => answer);
		const runner = new SearchProbeRunner({ provider: p, expectedProvider: 'searxng', log: () => {}, random: () => 0.5 });
		runner.start();
		runner.start();
		await vi.advanceTimersByTimeAsync(SEARCH_PROBE_FIRST_DELAY_MS - 1);
		expect(p.search).toHaveBeenCalledTimes(0);
		await vi.advanceTimersByTimeAsync(SEARCH_PROBE_FIRST_DELAY_MS / 2 + 1);
		expect(p.search).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(SEARCH_PROBE_INTERVAL_MS);
		expect(p.search).toHaveBeenCalledTimes(2);
		runner.stop();
		await vi.advanceTimersByTimeAsync(SEARCH_PROBE_INTERVAL_MS * 3);
		expect(p.search).toHaveBeenCalledTimes(2);
	});

	it('moves each interval by at most its jitter', async () => {
		vi.useFakeTimers();
		const p = provider('searxng', async () => answer);
		const runner = new SearchProbeRunner({ provider: p, expectedProvider: 'searxng', log: () => {}, random: () => 0 });
		runner.start();
		await vi.advanceTimersByTimeAsync(SEARCH_PROBE_FIRST_DELAY_MS);
		expect(p.search).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(SEARCH_PROBE_INTERVAL_MS - SEARCH_PROBE_JITTER_MS - 1);
		expect(p.search).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(p.search).toHaveBeenCalledTimes(2);
		runner.stop();
	});

	it('does not start a second run while one is in flight', async () => {
		let release: (r: SearchResult[]) => void = () => {};
		const p = provider('searxng', () => new Promise<SearchResult[]>((r) => { release = r; }));
		const runner = new SearchProbeRunner({ provider: p, expectedProvider: 'searxng', log: () => {} });
		const first = runner.runOnce();
		expect(await runner.runOnce()).toBe('pending');
		release(answer);
		expect(await first).toBe('ok');
		expect(p.search).toHaveBeenCalledTimes(1);
	});
});

describe('the unresponsive engines of the probe call', () => {
	const probeHash = createHash('sha256').update(SEARCH_PROBE_QUERY).digest('hex').slice(0, 16);

	it('are taken from the event of the probe query, not from a search of a run at the same moment', async () => {
		const ch = channel(`test:probe:${String(Math.random())}`);
		const observe = observeProbeUnresponsive(ch);
		const got = await observe(async () => {
			ch.publish({ queryHash: 'someone-else0000', unresponsiveEngines: ['x', 'y', 'z'] });
			ch.publish({ queryHash: probeHash, unresponsiveEngines: ['brave'] });
			return answer;
		});
		expect(got).toEqual({ results: answer, unresponsive: ['brave'] });
		expect(ch.hasSubscribers).toBe(false);
	});
});

describe('the probe on a SearXNG backend whose engines are suspended', () => {
	afterEach(() => { vi.unstubAllGlobals(); });

	it('reads the unresponsive engines SearXNG publishes for its call, and turns degraded', async () => {
		vi.stubGlobal('fetch', vi.fn(async () => ({
			ok: true,
			json: async () => ({
				results: [{ title: 'Zürich', url: 'https://de.wikipedia.org/wiki/Z%C3%BCrich', content: 's', engine: 'bing' }],
				unresponsive_engines: [['brave', 'Suspended: too many requests'], ['duckduckgo', 'Suspended: CAPTCHA'], ['mojeek', 'Suspended: access denied']],
			}),
		})));
		const runner = new SearchProbeRunner({
			provider: new SearXNGProvider('http://localhost:8888'),
			expectedProvider: 'searxng',
			observeUnresponsive: observeProbeUnresponsive(channels.webSearch),
			log: () => {},
		});
		expect(await runner.runOnce()).toBe('degraded');
	});

	it('stays ok when all its engines answer', async () => {
		vi.stubGlobal('fetch', vi.fn(async () => ({
			ok: true,
			json: async () => ({ results: [{ title: 'Zürich', url: 'https://de.wikipedia.org/wiki/Z%C3%BCrich', content: 's', engine: 'bing' }], unresponsive_engines: [] }),
		})));
		const runner = new SearchProbeRunner({
			provider: new SearXNGProvider('http://localhost:8888'),
			expectedProvider: 'searxng',
			observeUnresponsive: observeProbeUnresponsive(channels.webSearch),
			log: () => {},
		});
		expect(await runner.runOnce()).toBe('ok');
	});
});
