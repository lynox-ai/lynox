import { describe, it, expect, vi, afterEach } from 'vitest';
import { channel } from 'node:diagnostics_channel';
import { readFileSync } from 'node:fs';
import {
	hasEmptyHost, judgeSearchProbe, observeProbeEngines, probeTarget, SearchProbeRunner,
	SEARCH_PROBE_FIRST_DELAY_MS, SEARCH_PROBE_INTERVAL_MS, SEARCH_PROBE_JITTER_MS, SEARCH_PROBE_MIN_WEB_ENGINES, SEARCH_PROBE_QUERY,
} from './search-probe.js';
import type { ProbeObservation } from './search-probe.js';
import type { SearchProvider, SearchResult } from './search-provider.js';
import { BraveSearchProvider, FallbackSearchProvider, SearchDailyLimitError, SearXNGProvider, hashQuery } from './search-provider.js';
import { channels } from '../../core/observability.js';

const hit = (url: string): SearchResult => ({ title: 't', url, snippet: 's' });
const answer = [hit('https://www.stadt-zuerich.ch/de.html'), hit('https://de.wikipedia.org/wiki/Z%C3%BCrich')];

describe('the search probe verdict', () => {
	it('is ok when a hit reaches the expected site and every link has a host', () => {
		const v = judgeSearchProbe({ results: answer });
		expect(v).toEqual({ status: 'ok', reasons: [], results: 2, matching: 1, emptyHost: 0, webEngines: undefined });
	});

	it('is degraded when nothing came back', () => {
		const v = judgeSearchProbe({ results: [] });
		expect(v.status).toBe('degraded');
		expect(v.reasons).toEqual(['no-results']);
	});

	it('is degraded when a link names no host, even next to a good hit', () => {
		const v = judgeSearchProbe({ results: [...answer, hit('http:///go/v1/abc')] });
		expect(v.status).toBe('degraded');
		expect(v.reasons).toEqual(['empty-host']);
		expect(v.emptyHost).toBe(1);
	});

	it('is degraded when results come back but none reaches the expected site', () => {
		const junk = [hit('https://www.google.com/'), hit('https://de.wikipedia.org/wiki/Stadt_Z%C3%BCrich')];
		const v = judgeSearchProbe({ results: junk });
		expect(v.status).toBe('degraded');
		expect(v.reasons).toEqual(['no-matching-hit']);
		expect(v.matching).toBe(0);
	});

	it('counts the expected site only by its host, never by a host or path that names it', () => {
		const lookalikes = [
			hit('https://stadt-zuerich.ch.example.test/'),
			hit('https://notstadt-zuerich.ch/'),
			hit('https://de.wikipedia.org/wiki/stadt-zuerich.ch'),
		];
		expect(judgeSearchProbe({ results: lookalikes }).reasons).toEqual(['no-matching-hit']);
	});

	it('counts the expected site with a subdomain and with a trailing dot', () => {
		expect(judgeSearchProbe({ results: [hit('https://stadt-zuerich.ch./')] }).matching).toBe(1);
		expect(judgeSearchProbe({ results: [hit('https://www.stadt-zuerich.ch/')] }).matching).toBe(1);
	});

	it('is degraded on a sidecar where fewer than two web engines answered, whatever its other engines brought', () => {
		const v = judgeSearchProbe({ results: answer, engineHits: { bing: 8, wikipedia: 1, wikidata: 1 } });
		expect(v.status).toBe('degraded');
		expect(v.reasons).toEqual(['single-engine']);
		expect(v.webEngines).toBe(1);
	});

	it('is ok on a sidecar with as many web engines as it asks for, and counts no engine that brought nothing', () => {
		const engines = Object.fromEntries(Array.from({ length: SEARCH_PROBE_MIN_WEB_ENGINES }, (_, i) => [`web${String(i)}`, 3]));
		expect(judgeSearchProbe({ results: answer, engineHits: engines }).status).toBe('ok');
		expect(judgeSearchProbe({ results: answer, engineHits: { ...engines, web0: 0 } }).status).toBe('degraded');
	});

	it('does not count a hit on the expected site that only a non-web engine of the backend brought', () => {
		const fromWikidata = { ...hit('https://www.stadt-zuerich.ch/'), engines: ['wikidata'] };
		const fromWeb = { ...hit('https://www.stadt-zuerich.ch/de.html'), engines: ['wikidata', 'bing'] };
		expect(judgeSearchProbe({ results: [fromWikidata] }).reasons).toEqual(['no-matching-hit']);
		expect(judgeSearchProbe({ results: [fromWikidata, fromWeb] }).matching).toBe(1);
	});

	it('does not apply the engine rule to a backend that names no engines, as Brave', () => {
		const v = judgeSearchProbe({ results: answer, engineHits: undefined });
		expect(v.status).toBe('ok');
		expect(v.webEngines).toBeUndefined();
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
		expect(hasEmptyHost('https://www.stadt-zuerich.ch/')).toBe(false);
	});
});

describe('the timed search probe', () => {
	const provider = (name: string, impl: () => Promise<SearchResult[]>): SearchProvider => ({ name, search: vi.fn(impl) });

	afterEach(() => { vi.useRealTimers(); });

	it('reports pending before its first run, and the verdict after it', async () => {
		const p = provider('brave', async () => answer);
		const lines: string[] = [];
		const runner = new SearchProbeRunner({ provider: p, log: (l) => lines.push(l) });
		expect(runner.state()).toBe('pending');
		expect(await runner.runOnce()).toBe('ok');
		expect(runner.state()).toBe('ok');
		expect(p.search).toHaveBeenCalledWith(SEARCH_PROBE_QUERY, { maxResults: 10 }, undefined);
		expect(lines).toEqual(['[lynox] search probe: ok provider=brave results=2 matching=1 empty_host=0']);
	});

	it('turns degraded on junk results and logs the reasons and counts only, never the query or a host', async () => {
		const junk = [hit('http:///go/v1/abc'), hit('https://unrelated.example.test/')];
		const lines: string[] = [];
		const runner = new SearchProbeRunner({ provider: provider('brave', async () => junk), log: (l) => lines.push(l) });
		expect(await runner.runOnce()).toBe('degraded');
		expect(lines).toEqual(['[lynox] search probe: degraded provider=brave results=2 matching=0 empty_host=1 reasons=empty-host,no-matching-hit']);
	});

	it('probes the primary of a fallback pair, so a failing primary is degraded although the secondary answers', async () => {
		const primary = provider('brave', async () => { throw new Error('Brave Search API error 401'); });
		const secondary = provider('searxng', async () => answer);
		const pair = new FallbackSearchProvider(primary, secondary);
		expect(probeTarget(pair)).toBe(primary);
		const runner = new SearchProbeRunner({ provider: probeTarget(pair), log: () => {} });
		expect(await runner.runOnce()).toBe('degraded');
		expect(secondary.search).not.toHaveBeenCalled();
	});

	it('on a shared key, calls the provider at most once per UTC day and keeps the verdict between', async () => {
		let now = new Date('2026-12-18T01:00:00Z');
		const p = provider('brave', async () => answer);
		const runner = new SearchProbeRunner({ provider: p, log: () => {}, oncePerUtcDay: true, now: () => now });
		expect(await runner.runOnce()).toBe('ok');
		now = new Date('2026-12-18T07:00:00Z');
		expect(await runner.runOnce()).toBe('ok');
		now = new Date('2026-12-18T23:30:00Z');
		await runner.runOnce();
		expect(p.search).toHaveBeenCalledTimes(1);
		now = new Date('2026-12-19T00:10:00Z');
		await runner.runOnce();
		expect(p.search).toHaveBeenCalledTimes(2);
	});

	it('on a shared key, a probe that hits the spent bound still counts as the day\'s one call', async () => {
		const now = new Date('2026-12-18T01:00:00Z');
		const p = provider('brave', async () => { throw new SearchDailyLimitError(true); });
		const runner = new SearchProbeRunner({ provider: p, log: () => {}, oncePerUtcDay: true, now: () => now });
		expect(await runner.runOnce()).toBe('limited');
		expect(await runner.runOnce()).toBe('limited');
		expect(p.search).toHaveBeenCalledTimes(1);
	});

	it('on a shared key, a probe whose backend fails still counts as the day\'s one call', async () => {
		const now = new Date('2026-12-18T01:00:00Z');
		const p = provider('brave', async () => { throw new Error('Brave Search API error 503'); });
		const runner = new SearchProbeRunner({ provider: p, log: () => {}, oncePerUtcDay: true, now: () => now });
		expect(await runner.runOnce()).toBe('degraded');
		expect(await runner.runOnce()).toBe('degraded');
		expect(p.search).toHaveBeenCalledTimes(1);
	});

	it('reads a spent daily bound as limited, not degraded, and logs only the word', async () => {
		const lines: string[] = [];
		const runner = new SearchProbeRunner({ provider: provider('brave', async () => { throw new SearchDailyLimitError(true); }), log: (l) => lines.push(l) });
		expect(await runner.runOnce()).toBe('limited');
		expect(lines).toEqual(['[lynox] search probe: limited provider=brave']);
	});

	it('a bound spent while the last call failed, or with no call since boot, stays degraded', async () => {
		for (const lastCallOk of [false, undefined]) {
			const lines: string[] = [];
			const runner = new SearchProbeRunner({ provider: provider('brave', async () => { throw new SearchDailyLimitError(lastCallOk); }), log: (l) => lines.push(l) });
			expect(await runner.runOnce()).toBe('degraded');
			expect(lines).toEqual(['[lynox] search probe: degraded provider=brave error=SearchDailyLimitError']);
		}
	});

	it('the real Brave provider: a bound spent on failing calls reads degraded, one spent on answered calls limited', async () => {
		for (const [status, want] of [[503, 'degraded'], [200, 'limited']] as const) {
			let left = 1;
			vi.stubGlobal('fetch', vi.fn(async () => ({ ok: status === 200, status, json: async () => ({ web: { results: [] } }) })));
			try {
				const brave = new BraveSearchProvider('BSA-probe-test-key', { quota: { take: () => (left-- > 0 ? 'ok' : 'limit') } });
				await brave.search('a user search').catch(() => undefined);
				const runner = new SearchProbeRunner({ provider: brave, log: () => {}, oncePerUtcDay: true, now: () => new Date('2026-12-18T09:00:00Z') });
				expect(await runner.runOnce()).toBe(want);
			} finally {
				vi.unstubAllGlobals();
			}
		}
	});

	it('the real Brave provider: an answered call, then failing calls spend the bound, reads degraded', async () => {
		let left = 2;
		let status = 200;
		vi.stubGlobal('fetch', vi.fn(async () => ({ ok: status === 200, status, json: async () => ({ web: { results: [] } }) })));
		try {
			const brave = new BraveSearchProvider('BSA-probe-test-key', { quota: { take: () => (left-- > 0 ? 'ok' : 'limit') } });
			await brave.search('answered');
			status = 503;
			await brave.search('failed').catch(() => undefined);
			const runner = new SearchProbeRunner({ provider: brave, log: () => {}, oncePerUtcDay: true, now: () => new Date('2026-12-18T09:00:00Z') });
			expect(await runner.runOnce()).toBe('degraded');
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it('the first take on an unreadable count reads degraded: a fault on the instance, not a quiet day', async () => {
		vi.stubGlobal('fetch', vi.fn());
		try {
			const brave = new BraveSearchProvider('BSA-probe-test-key', { quota: { take: () => 'unavailable' } });
			const runner = new SearchProbeRunner({ provider: brave, log: () => {} });
			expect(await runner.runOnce()).toBe('degraded');
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it('a plain error with the limit wording is still degraded: only the provider\'s own class says limited', async () => {
		const runner = new SearchProbeRunner({ provider: provider('brave', async () => { throw new Error('Brave Search daily limit for this instance reached'); }), log: () => {} });
		expect(await runner.runOnce()).toBe('degraded');
	});

	it('on the managed key with the bound spent before the probe: the real Brave provider reads limited and sends nothing', async () => {
		const fetchMock = vi.fn();
		vi.stubGlobal('fetch', fetchMock);
		try {
			let left = 1;
			fetchMock.mockImplementation(async () => ({ ok: true, status: 200, json: async () => ({ web: { results: [] } }) }));
			const pair = new FallbackSearchProvider(new BraveSearchProvider('BSA-probe-test-key', { quota: { take: () => (left-- > 0 ? 'ok' : 'limit') } }), null);
			await pair.search('the user search that spent the bound');
			expect(fetchMock).toHaveBeenCalledTimes(1);
			const runner = new SearchProbeRunner({ provider: probeTarget(pair), log: () => {}, oncePerUtcDay: true, now: () => new Date('2026-12-18T09:00:00Z') });
			expect(await runner.runOnce()).toBe('limited');
			expect(fetchMock).toHaveBeenCalledTimes(1);
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it('the next UTC day after a spent bound probes again and can turn ok', async () => {
		let now = new Date('2026-12-18T09:00:00Z');
		let spent = true;
		const p = provider('brave', async () => { if (spent) throw new SearchDailyLimitError(true); return answer; });
		const runner = new SearchProbeRunner({ provider: p, log: () => {}, oncePerUtcDay: true, now: () => now });
		expect(await runner.runOnce()).toBe('limited');
		now = new Date('2026-12-19T00:05:00Z');
		spent = false;
		expect(await runner.runOnce()).toBe('ok');
	});

	it('without the shared-key setting, probes on every run', async () => {
		const p = provider('brave', async () => answer);
		const runner = new SearchProbeRunner({ provider: p, log: () => {}, now: () => new Date('2026-12-18T01:00:00Z') });
		await runner.runOnce();
		await runner.runOnce();
		expect(p.search).toHaveBeenCalledTimes(2);
	});

	it('spends the daily bound like any search: the probe goes through the Brave provider and its count', async () => {
		const take = vi.fn((): 'ok' => 'ok');
		vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ web: { results: [] } }) })));
		try {
			const pair = new FallbackSearchProvider(new BraveSearchProvider('BSA-probe-test-key', { quota: { take } }), null);
			const runner = new SearchProbeRunner({ provider: probeTarget(pair), log: () => {}, oncePerUtcDay: true });
			await runner.runOnce();
			expect(take).toHaveBeenCalledTimes(1);
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it('probes any other provider as it is', () => {
		const p = provider('searxng', async () => answer);
		expect(probeTarget(p)).toBe(p);
	});

	it('the engine hands the probe the probe target, not the registered provider', () => {
		const src = readFileSync(new URL('../../core/engine.ts', import.meta.url), 'utf8');
		const begin = src.indexOf('const { SearchProbeRunner, observeProbeEngines, probeTarget }');
		const end = src.indexOf('this._searchProbe.start();');
		expect(begin).toBeGreaterThanOrEqual(0);
		expect(end).toBeGreaterThan(begin);
		const wiring = src.slice(begin, end);
		expect(wiring).toContain('const provider = probeTarget(this._searchProvider);');
		expect(wiring).toMatch(/^\s*provider,$/m);
	});

	it('turns degraded when the provider throws, and logs only the error kind', async () => {
		const lines: string[] = [];
		const runner = new SearchProbeRunner({ provider: provider('brave', async () => { throw new TypeError('secret detail'); }), log: (l) => lines.push(l) });
		expect(await runner.runOnce()).toBe('degraded');
		expect(lines).toEqual(['[lynox] search probe: degraded provider=brave error=TypeError']);
	});

	it('judges by engines and logs their counts when the backend reports them', async () => {
		const observe = async (run: () => Promise<SearchResult[]>): Promise<ProbeObservation> => ({ results: await run(), engineHits: { bing: 5 }, unresponsive: ['brave', 'duckduckgo'] });
		const lines: string[] = [];
		const runner = new SearchProbeRunner({ provider: provider('searxng', async () => answer), observeEngines: observe, log: (l) => lines.push(l) });
		expect(await runner.runOnce()).toBe('degraded');
		expect(lines).toEqual(['[lynox] search probe: degraded provider=searxng results=2 matching=1 empty_host=0 web_engines=1 unresponsive=2 reasons=single-engine']);
	});

	it('recovers to ok on the next good run', async () => {
		let good = false;
		const runner = new SearchProbeRunner({ provider: provider('brave', async () => (good ? answer : [])), log: () => {} });
		expect(await runner.runOnce()).toBe('degraded');
		good = true;
		expect(await runner.runOnce()).toBe('ok');
	});

	it('runs first a few minutes after start, then on its interval, and not after stop', async () => {
		vi.useFakeTimers();
		const p = provider('brave', async () => answer);
		const runner = new SearchProbeRunner({ provider: p, log: () => {}, random: () => 0.5 });
		runner.start();
		await vi.advanceTimersByTimeAsync(SEARCH_PROBE_FIRST_DELAY_MS * 1.5 - 1);
		expect(p.search).toHaveBeenCalledTimes(0);
		await vi.advanceTimersByTimeAsync(1);
		expect(p.search).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(SEARCH_PROBE_INTERVAL_MS);
		expect(p.search).toHaveBeenCalledTimes(2);
		runner.stop();
		await vi.advanceTimersByTimeAsync(SEARCH_PROBE_INTERVAL_MS * 3);
		expect(p.search).toHaveBeenCalledTimes(2);
	});

	it('schedules once when started twice', () => {
		vi.useFakeTimers();
		const runner = new SearchProbeRunner({ provider: provider('brave', async () => answer), log: () => {}, random: () => 0 });
		runner.start();
		runner.start();
		expect(vi.getTimerCount()).toBe(1);
		runner.stop();
	});

	it.each([
		['earliest', 0, -SEARCH_PROBE_JITTER_MS],
		['latest', 1, SEARCH_PROBE_JITTER_MS],
	])('moves its interval by at most its jitter (%s)', async (_label, r, shift) => {
		vi.useFakeTimers();
		const p = provider('brave', async () => answer);
		const runner = new SearchProbeRunner({ provider: p, log: () => {}, random: () => r });
		runner.start();
		await vi.advanceTimersByTimeAsync(SEARCH_PROBE_FIRST_DELAY_MS * (1 + r));
		expect(p.search).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(SEARCH_PROBE_INTERVAL_MS + shift - 1);
		expect(p.search).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(p.search).toHaveBeenCalledTimes(2);
		runner.stop();
	});

	it('schedules nothing more when stopped while a run is in flight', async () => {
		vi.useFakeTimers();
		let release: (r: SearchResult[]) => void = () => {};
		const p = provider('brave', () => new Promise<SearchResult[]>((r) => { release = r; }));
		const runner = new SearchProbeRunner({ provider: p, log: () => {}, random: () => 0 });
		runner.start();
		await vi.advanceTimersByTimeAsync(SEARCH_PROBE_FIRST_DELAY_MS);
		expect(p.search).toHaveBeenCalledTimes(1);
		runner.stop();
		release(answer);
		await vi.advanceTimersByTimeAsync(0);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('does not start a second run while one is in flight', async () => {
		let release: (r: SearchResult[]) => void = () => {};
		const p = provider('brave', () => new Promise<SearchResult[]>((r) => { release = r; }));
		const runner = new SearchProbeRunner({ provider: p, log: () => {} });
		const first = runner.runOnce();
		expect(await runner.runOnce()).toBe('pending');
		release(answer);
		expect(await first).toBe('ok');
		expect(p.search).toHaveBeenCalledTimes(1);
	});
});

describe('the engine report of the probe call', () => {
	it('is taken from the report of the probe query, not from a search of a run at the same moment', async () => {
		const ch = channel(`test:probe:${String(Math.random())}`);
		const got = await observeProbeEngines(ch)(async () => {
			ch.publish({ queryHash: hashQuery(SEARCH_PROBE_QUERY), engines: { bing: 4 }, unresponsiveEngines: ['brave'] });
			ch.publish({ queryHash: hashQuery('someone else'), engines: { x: 9 }, unresponsiveEngines: ['y'] });
			return answer;
		});
		expect(got).toEqual({ results: answer, engineHits: { bing: 4 }, unresponsive: ['brave'] });
		expect(ch.hasSubscribers).toBe(false);
	});

	it('stops listening when the call throws', async () => {
		const ch = channel(`test:probe:${String(Math.random())}`);
		await expect(observeProbeEngines(ch)(async () => { throw new Error('down'); })).rejects.toThrow('down');
		expect(ch.hasSubscribers).toBe(false);
	});
});

describe('the probe on a SearXNG sidecar', () => {
	afterEach(() => { vi.unstubAllGlobals(); });

	const sidecar = (results: Array<{ url: string; engine: string }>, unresponsive: Array<[string, string]>): SearchProbeRunner => {
		vi.stubGlobal('fetch', vi.fn(async () => ({
			ok: true,
			json: async () => ({ results: results.map((r) => ({ title: 't', content: 's', ...r })), unresponsive_engines: unresponsive }),
		})));
		return new SearchProbeRunner({ provider: new SearXNGProvider('http://localhost:8888'), observeEngines: observeProbeEngines(channels.webSearch), log: () => {} });
	};

	it('turns degraded when all its web engines but one are suspended, though that one still finds the site', async () => {
		const runner = sidecar(
			[{ url: 'https://www.stadt-zuerich.ch/', engine: 'bing' }, { url: 'https://de.wikipedia.org/wiki/Z%C3%BCrich', engine: 'wikipedia' }],
			[['brave', 'Suspended: too many requests'], ['duckduckgo', 'Suspended: CAPTCHA'], ['mojeek', 'Suspended: access denied']],
		);
		expect(await runner.runOnce()).toBe('degraded');
	});

	it('stays ok when its web engines bring the same pages, merged into hits that name the first engine only', async () => {
		vi.stubGlobal('fetch', vi.fn(async () => ({
			ok: true,
			json: async () => ({
				results: [
					{ title: 't', content: 's', url: 'https://www.stadt-zuerich.ch/', engine: 'google', engines: ['google', 'bing', 'brave'] },
					{ title: 't', content: 's', url: 'https://www.stadt-zuerich.ch/de.html', engine: 'google', engines: ['google', 'bing'] },
				],
				unresponsive_engines: [],
			}),
		})));
		const runner = new SearchProbeRunner({ provider: new SearXNGProvider('http://localhost:8888'), observeEngines: observeProbeEngines(channels.webSearch), log: () => {} });
		expect(await runner.runOnce()).toBe('ok');
	});

	it('turns degraded when only its wikidata engine brings the site, though two web engines bring other pages', async () => {
		const runner = sidecar(
			[{ url: 'https://www.stadt-zuerich.ch/', engine: 'wikidata' }, { url: 'https://unrelated.example.test/a', engine: 'bing' }, { url: 'https://unrelated.example.test/b', engine: 'qwant' }],
			[],
		);
		expect(await runner.runOnce()).toBe('degraded');
	});

	it('stays ok when two of its web engines find the site, though others are suspended', async () => {
		const runner = sidecar(
			[{ url: 'https://www.stadt-zuerich.ch/', engine: 'bing' }, { url: 'https://www.stadt-zuerich.ch/de.html', engine: 'qwant' }],
			[['google', 'Suspended: CAPTCHA'], ['duckduckgo', 'Suspended: CAPTCHA']],
		);
		expect(await runner.runOnce()).toBe('ok');
	});
});
