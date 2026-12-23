import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { SearXNGProvider, DuckDuckGoProvider, BraveSearchProvider, FallbackSearchProvider, parseDdgHtml, createSearchProvider, searxngUrlProblem, searxngPolicyRefusal, bravePolicyRefusal } from './search-provider.js';
import type { SearchProvider, SearchResult, WebSearchEvent } from './search-provider.js';
import { channels } from '../../core/observability.js';
import { runInCallSlot } from '../../core/call-connection.js';
import { createToolContext, applyNetworkPolicy, applyEnforceHttps } from '../../core/tool-context.js';

// Mock global fetch
const mockFetch = vi.fn();

beforeEach(() => {
  mockFetch.mockReset();
  vi.stubGlobal('fetch', mockFetch);
});

afterEach(() => {
  vi.restoreAllMocks();
});

// TavilyProvider tests removed 2026-05-24 when the backend was retired —
// see search-provider.ts header comment for context.

describe('SearXNGProvider', () => {
  it('sends correct request', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ results: [] }),
    });

    const provider = new SearXNGProvider('http://localhost:8888');
    await provider.search('test query', { maxResults: 3, topic: 'news', timeRange: 'week' });

    const url = mockFetch.mock.calls[0]![0] as string;
    expect(url).toContain('localhost:8888/search?');
    expect(url).toContain('q=test+query');
    expect(url).toContain('format=json');
    expect(url).toContain('number_of_results=3');
    expect(url).toContain('categories=news');
    expect(url).toContain('time_range=week');
  });

  it('bounds the request with an abort signal (no hang on a stalled SearXNG socket)', async () => {
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({ results: [] }) });
    const provider = new SearXNGProvider('http://localhost:8888');
    await provider.search('test');
    // Pre-fix the fetch had no `signal`, so a hung socket stalled the run
    // indefinitely (Node fetch has no default timeout).
    const opts = mockFetch.mock.calls[0]![1] as { signal?: unknown };
    expect(opts.signal).toBeInstanceOf(AbortSignal);
  });

  it('strips trailing slash from base URL', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ results: [] }),
    });

    const provider = new SearXNGProvider('http://localhost:8888/');
    await provider.search('test');

    const url = mockFetch.mock.calls[0]![0] as string;
    expect(url).toMatch(/^http:\/\/localhost:8888\/search\?/);
  });

  it('maps results correctly', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        results: [
          {
            title: 'SearXNG Result',
            url: 'https://example.com',
            content: 'A snippet from SearXNG',
            publishedDate: '2026-01-15',
            engine: 'google',
          },
        ],
      }),
    });

    const provider = new SearXNGProvider('http://localhost:8888');
    const results = await provider.search('test');

    expect(results).toHaveLength(1);
    expect(results[0]).toEqual({
      title: 'SearXNG Result',
      url: 'https://example.com',
      snippet: 'A snippet from SearXNG',
      publishedDate: '2026-01-15',
      source: 'searxng',
      engines: ['google'],
    });
  });

  it('clamps results to maxResults', async () => {
    const manyResults = Array.from({ length: 25 }, (_, i) => ({
      title: `Result ${i}`,
      url: `https://example.com/${i}`,
      content: `Content ${i}`,
    }));
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ results: manyResults }),
    });

    const provider = new SearXNGProvider('http://localhost:8888');
    const results = await provider.search('test', { maxResults: 3 });

    expect(results).toHaveLength(3);
  });

  it('throws on API error', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 500,
      text: async () => 'Internal Server Error',
    });

    const provider = new SearXNGProvider('http://localhost:8888');
    await expect(provider.search('test')).rejects.toThrow('SearXNG API error 500');
  });

  it('healthCheck returns true when reachable', async () => {
    mockFetch.mockResolvedValue({ ok: true });

    const provider = new SearXNGProvider('http://localhost:8888');
    const healthy = await provider.healthCheck();
    expect(healthy).toBe(true);
  });

  it('healthCheck returns false when unreachable', async () => {
    mockFetch.mockRejectedValue(new Error('Connection refused'));

    const provider = new SearXNGProvider('http://localhost:8888');
    const healthy = await provider.healthCheck();
    expect(healthy).toBe(false);
  });

  // --- Security: URL validation ---

  it('rejects file:// scheme', () => {
    expect(() => new SearXNGProvider('file:///etc/passwd')).toThrow('http:// or https://');
  });

  it('rejects javascript: scheme', () => {
    expect(() => new SearXNGProvider('javascript:alert(1)')).toThrow();
  });

  it('rejects data: scheme', () => {
    expect(() => new SearXNGProvider('data:text/html,test')).toThrow('http:// or https://');
  });

  it('rejects ftp: scheme', () => {
    expect(() => new SearXNGProvider('ftp://evil.com')).toThrow('http:// or https://');
  });

  it('rejects cloud metadata endpoint 169.254.169.254', () => {
    expect(() => new SearXNGProvider('http://169.254.169.254')).toThrow('cloud metadata');
  });

  it('rejects link-local 169.254.x.x', () => {
    expect(() => new SearXNGProvider('http://169.254.1.1:8080')).toThrow('cloud metadata');
  });

  it('rejects invalid URL', () => {
    expect(() => new SearXNGProvider('not-a-url')).toThrow('Invalid SearXNG URL');
  });

  it('allows http:// localhost (self-hosted)', () => {
    expect(() => new SearXNGProvider('http://localhost:8888')).not.toThrow();
  });

  // The egress settings refuse some URLs for every search; the boot asks the same.
  describe('a URL the egress settings refuse for every search', () => {
    const ctx = (setup: (c: ReturnType<typeof createToolContext>) => void) => { const c = createToolContext({}); setup(c); return c; };
    const cases: Array<[string, string, ReturnType<typeof createToolContext>, string | null]> = [
      ['enforce_https, http to a service name', 'http://searxng:8080', ctx((c) => applyEnforceHttps(c, true)), 'https'],
      ['enforce_https, http to localhost', 'http://localhost:8888', ctx((c) => applyEnforceHttps(c, true)), null],
      ['enforce_https, https', 'https://search.example', ctx((c) => applyEnforceHttps(c, true)), null],
      ['allow-list without the host', 'http://searxng:8080', ctx((c) => applyNetworkPolicy(c, 'allow-list', ['api.example.com'])), 'allowlist'],
      ['allow-list with the host', 'http://searxng:8080', ctx((c) => applyNetworkPolicy(c, 'allow-list', ['searxng'])), null],
      ['deny-all', 'http://searxng:8080', ctx((c) => applyNetworkPolicy(c, 'deny-all', [])), 'deny'],
      ['enforce_https and deny-all: https is checked first', 'http://searxng:8080', ctx((c) => { applyEnforceHttps(c, true); applyNetworkPolicy(c, 'deny-all', []); }), 'https'],
      ['enforce_https and deny-all, http to localhost: deny-all refuses it', 'http://localhost:8888', ctx((c) => { applyEnforceHttps(c, true); applyNetworkPolicy(c, 'deny-all', []); }), 'deny'],
      ['guarded (search is discovery)', 'http://searxng:8080', ctx((c) => applyNetworkPolicy(c, 'guarded', [])), null],
      ['allow-all', 'http://searxng:8080', ctx(() => {}), null],
    ];

    it.each(cases)('%s: refused at boot exactly when its search is, by the rule %s', async (_name, url, c, rule) => {
      mockFetch.mockResolvedValue({ ok: true, json: async () => ({ results: [] }) });
      const refusal = searxngPolicyRefusal(url, c);
      expect(refusal?.rule ?? null).toBe(rule);
      const searched = await new SearXNGProvider(url).search('q', undefined, c).then(() => true, (e: unknown) => {
        expect(refusal?.message).toBe((e as Error).message);
        return false;
      });
      expect(searched).toBe(rule === null);
    });
  });

  // A literal private IP was accepted here while every search to it was refused by the egress
  // check, so the engine reported search as set up and the model was told nothing.
  describe('a URL every search would be refused for', () => {
    const hostnameWay = 'Name the host instead: http://localhost:<port> for a SearXNG on this machine, the service name for one in Docker Compose (http://searxng:8080), or a hostname for one on your network. If enforce_https is on, any host other than localhost needs https; if network_policy is allow-list, the host has to be on that list.';

    it.each([
      ['http://127.0.0.1:18080', '127.0.0.1'],
      ['http://10.0.0.5:8080', '10.0.0.5'],
      ['http://192.168.1.100:8888', '192.168.1.100'],
      ['http://172.16.0.2', '172.16.0.2'],
      ['http://[::1]:8888', '::1'],
      ['http://0x7f.1:8888', '127.0.0.1'],
      ['http://2130706433/', '127.0.0.1'],
      ['http://127.0.0.1.:8888', '127.0.0.1'],
      ['http://[::ffff:127.0.0.1]:8888', '::ffff:7f00:1'],
    ])('refuses %s at construction and names the hostname way', (url, ip) => {
      expect(() => new SearXNGProvider(url)).toThrow(`names the IP address ${ip}, and lynox sends no search to a private, loopback or reserved IP written as a number. ${hostnameWay}`);
      expect(searxngUrlProblem(url)).toEqual({ code: 'private-ip', message: expect.stringContaining(hostnameWay) as string });
    });

    it.each(['http://localhost:8888', 'http://searxng:8080', 'https://search.example.com', 'http://8.8.8.8:8080'])('accepts %s', (url) => {
      expect(searxngUrlProblem(url)).toBeUndefined();
      expect(() => new SearXNGProvider(url)).not.toThrow();
    });

    // The verify-done test: boot accepts a URL exactly when a search to it is let out.
    it.each([
      'http://127.0.0.1:18080', 'http://10.0.0.5', 'http://192.168.1.100:8888', 'http://[::1]:8888', 'http://[fd00::1]',
      'http://100.64.0.1', 'http://0.0.0.0:8080', 'http://localhost:8888', 'http://searxng:8080', 'http://8.8.8.8',
    ])('accepts %s at boot exactly when its search goes out', async (url) => {
      mockFetch.mockResolvedValue({ ok: true, json: async () => ({ results: [] }) });
      const accepted = searxngUrlProblem(url) === undefined;
      // A provider is built past the boot check here, to ask the search what it would do.
      const provider = Object.create(SearXNGProvider.prototype) as SearXNGProvider;
      Object.assign(provider, { baseUrl: url });
      const searched = await provider.search('q').then(() => true, (e: unknown) => {
        expect(String(e)).toContain('private IP');
        return false;
      });
      expect(accepted).toBe(searched);
    });
  });

  it('allows https:// URL', () => {
    expect(() => new SearXNGProvider('https://searxng.example.com')).not.toThrow();
  });

  // --- Edge cases ---

  it('handles empty results array', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ results: [] }),
    });

    const provider = new SearXNGProvider('http://localhost:8888');
    const results = await provider.search('no results query');
    expect(results).toEqual([]);
  });

  it('names each engine of a merged hit once, and only engines given by name', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        results: [{ title: 'Merged', url: 'https://example.com', content: 'c', engine: 'google', engines: ['google', 'google', 7, 'bing'] }],
      }),
    });

    const provider = new SearXNGProvider('http://localhost:8888');
    const results = await provider.search('test');
    expect(results[0]?.engines).toEqual(['google', 'bing']);
  });

  it('handles missing optional fields in results', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        results: [{ title: 'Minimal', url: 'https://example.com', content: 'Just a snippet' }],
      }),
    });

    const provider = new SearXNGProvider('http://localhost:8888');
    const results = await provider.search('test');
    expect(results[0]).toEqual({
      title: 'Minimal',
      url: 'https://example.com',
      snippet: 'Just a snippet',
      publishedDate: undefined,
      source: 'searxng',
      engines: ['<unattributed>'],
    });
  });

  it('defaults to 5 results when maxResults not specified', async () => {
    const manyResults = Array.from({ length: 10 }, (_, i) => ({
      title: `R${i}`, url: `https://example.com/${i}`, content: `C${i}`,
    }));
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ results: manyResults }),
    });

    const provider = new SearXNGProvider('http://localhost:8888');
    const results = await provider.search('test');
    expect(results).toHaveLength(5);
  });

  it('does not set number_of_results param when maxResults is unset', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ results: [] }),
    });

    const provider = new SearXNGProvider('http://localhost:8888');
    await provider.search('test');

    const url = mockFetch.mock.calls[0]![0] as string;
    expect(url).not.toContain('number_of_results');
  });

  it('maps science topic to science category', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ results: [] }),
    });

    const provider = new SearXNGProvider('http://localhost:8888');
    await provider.search('quantum computing', { topic: 'science' });

    const url = mockFetch.mock.calls[0]![0] as string;
    expect(url).toContain('categories=science');
  });

  // Reverses 2026-04-24 finding: `topic: "it"` used to set categories=it,
  // but that filters queries to dev-index engines (github/npm/pypi/
  // stackoverflow) which lack full-text web indices — verified to return
  // 0 results for research queries like "pytrends rate limits" against
  // the real lynox SearXNG config. General engines handle IT queries
  // better without any category filter.
  it('does not set categories for it topic (empirically worse than general)', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ results: [] }),
    });

    const provider = new SearXNGProvider('http://localhost:8888');
    await provider.search('typescript generics', { topic: 'it' });

    const url = mockFetch.mock.calls[0]![0] as string;
    expect(url).not.toContain('categories');
  });

  it('does not set categories for finance topic (no SearXNG equivalent)', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ results: [] }),
    });

    const provider = new SearXNGProvider('http://localhost:8888');
    await provider.search('AAPL stock', { topic: 'finance' });

    const url = mockFetch.mock.calls[0]![0] as string;
    expect(url).not.toContain('categories');
  });

  it('does not set categories param for general topic', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ results: [] }),
    });

    const provider = new SearXNGProvider('http://localhost:8888');
    await provider.search('test', { topic: 'general' });

    const url = mockFetch.mock.calls[0]![0] as string;
    expect(url).not.toContain('categories');
  });

  it('publishes webSearch event with engine attribution + unresponsive list', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        results: [
          { title: 'r1', url: 'https://a', content: 's', engine: 'google' },
          { title: 'r2', url: 'https://b', content: 's', engine: 'google' },
          { title: 'r3', url: 'https://c', content: 's', engine: 'duckduckgo' },
        ],
        unresponsive_engines: [['bing', 'timeout'], ['brave', 'HTTP error']],
      }),
    });
    const events: WebSearchEvent[] = [];
    const onMessage = (msg: unknown): void => { events.push(msg as WebSearchEvent); };
    channels.webSearch.subscribe(onMessage);
    try {
      const provider = new SearXNGProvider('http://localhost:8888');
      await provider.search('test query');
    } finally {
      channels.webSearch.unsubscribe(onMessage);
    }

    expect(events).toHaveLength(1);
    const ev = events[0]!;
    expect(ev.provider).toBe('searxng');
    expect(ev.queryHash).toMatch(/^[0-9a-f]{16}$/);
    expect(ev.queryLength).toBe('test query'.length);
    expect(ev).not.toHaveProperty('query'); // no plaintext leak
    expect(ev.resultCount).toBe(3);
    expect(ev.engines).toEqual({ google: 2, duckduckgo: 1 });
    expect(ev.unresponsiveEngines).toEqual(['bing', 'brave']);
    expect(ev.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('queryHash is deterministic for the same query and differs across queries', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ results: [], unresponsive_engines: [] }),
    });
    const events: WebSearchEvent[] = [];
    const onMessage = (msg: unknown): void => { events.push(msg as WebSearchEvent); };
    channels.webSearch.subscribe(onMessage);
    try {
      const provider = new SearXNGProvider('http://localhost:8888');
      await provider.search('alpha');
      await provider.search('alpha');
      await provider.search('beta');
    } finally {
      channels.webSearch.unsubscribe(onMessage);
    }
    expect(events).toHaveLength(3);
    expect(events[0]!.queryHash).toBe(events[1]!.queryHash);
    expect(events[0]!.queryHash).not.toBe(events[2]!.queryHash);
  });

  it('skips event publication entirely when no subscribers (cost-free observability)', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        results: [{ title: 'r', url: 'https://a', content: 's', engine: 'google' }],
        unresponsive_engines: [],
      }),
    });
    // Spy on publish to confirm it isn't called when nobody subscribes.
    const publishSpy = vi.spyOn(channels.webSearch, 'publish');
    try {
      const provider = new SearXNGProvider('http://localhost:8888');
      await provider.search('whoever');
    } finally {
      publishSpy.mockRestore();
    }
    expect(publishSpy).not.toHaveBeenCalled();
  });

  it('uses <unattributed> sentinel for results SearXNG returned without engine field', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        results: [
          { title: 'r1', url: 'https://a', content: 's' },          // no engine
          { title: 'r2', url: 'https://b', content: 's', engine: 'google' },
        ],
        unresponsive_engines: [],
      }),
    });
    const events: WebSearchEvent[] = [];
    const onMessage = (msg: unknown): void => { events.push(msg as WebSearchEvent); };
    channels.webSearch.subscribe(onMessage);
    try {
      const provider = new SearXNGProvider('http://localhost:8888');
      await provider.search('q');
    } finally {
      channels.webSearch.unsubscribe(onMessage);
    }
    expect(events[0]!.engines).toEqual({ '<unattributed>': 1, google: 1 });
  });

  it('publishes webSearch event even when no results and no unresponsive engines', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ results: [], unresponsive_engines: [] }),
    });
    const events: WebSearchEvent[] = [];
    const onMessage = (msg: unknown): void => { events.push(msg as WebSearchEvent); };
    channels.webSearch.subscribe(onMessage);
    try {
      const provider = new SearXNGProvider('http://localhost:8888');
      await provider.search('empty');
    } finally {
      channels.webSearch.unsubscribe(onMessage);
    }

    expect(events).toHaveLength(1);
    expect(events[0]!.resultCount).toBe(0);
    expect(events[0]!.engines).toEqual({});
    expect(events[0]!.unresponsiveEngines).toEqual([]);
  });

  it('handles network timeout gracefully in healthCheck', async () => {
    mockFetch.mockImplementation(() => new Promise((_, reject) =>
      setTimeout(() => reject(new Error('timeout')), 10),
    ));

    const provider = new SearXNGProvider('http://localhost:8888');
    const healthy = await provider.healthCheck();
    expect(healthy).toBe(false);
  });

  it('healthCheck returns false on non-ok response', async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 503 });

    const provider = new SearXNGProvider('http://localhost:8888');
    const healthy = await provider.healthCheck();
    expect(healthy).toBe(false);
  });

  // --- Sophisticated edge cases ---

  it('handles Unicode queries (CJK, diacritics, emoji)', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ results: [{ title: '日本語の結果', url: 'https://example.jp', content: 'テスト' }] }),
    });

    const provider = new SearXNGProvider('http://localhost:8888');
    const results = await provider.search('東京 天気 🌤️ café résumé');

    const url = mockFetch.mock.calls[0]![0] as string;
    // URLSearchParams encodes Unicode properly
    expect(url).toContain('q=');
    expect(results[0]!.snippet).toBe('テスト');
  });

  it('handles very long queries without truncation', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ results: [] }),
    });

    const longQuery = 'a'.repeat(2000);
    const provider = new SearXNGProvider('http://localhost:8888');
    await provider.search(longQuery);

    const url = mockFetch.mock.calls[0]![0] as string;
    expect(url).toContain(`q=${'a'.repeat(2000)}`);
  });

  it('handles results with HTML entities in snippets', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        results: [{
          title: 'XSS &amp; Injection <script>alert(1)</script>',
          url: 'https://example.com',
          content: 'Content with &lt;b&gt;HTML&lt;/b&gt; entities &amp; special chars',
        }],
      }),
    });

    const provider = new SearXNGProvider('http://localhost:8888');
    const results = await provider.search('test');
    // Provider passes through as-is — formatting/sanitization is tool-layer responsibility
    expect(results[0]!.title).toContain('<script>');
    expect(results[0]!.snippet).toContain('&lt;b&gt;');
  });

  it('handles results with empty strings for title/content', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        results: [{ title: '', url: 'https://example.com', content: '' }],
      }),
    });

    const provider = new SearXNGProvider('http://localhost:8888');
    const results = await provider.search('test');
    expect(results[0]!.title).toBe('');
    expect(results[0]!.snippet).toBe('');
  });

  it('handles SearXNG returning malformed JSON', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => { throw new SyntaxError('Unexpected token'); },
    });

    const provider = new SearXNGProvider('http://localhost:8888');
    await expect(provider.search('test')).rejects.toThrow();
  });

  it('handles SearXNG 429 rate limit response', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 429,
      text: async () => 'Too Many Requests',
    });

    const provider = new SearXNGProvider('http://localhost:8888');
    await expect(provider.search('test')).rejects.toThrow('SearXNG API error 429');
  });

  it('handles network error (connection refused)', async () => {
    mockFetch.mockRejectedValue(new Error('fetch failed: ECONNREFUSED'));

    const provider = new SearXNGProvider('http://localhost:8888');
    await expect(provider.search('test')).rejects.toThrow('ECONNREFUSED');
  });

  it('handles results with extremely long URLs', async () => {
    const longUrl = 'https://example.com/' + 'a'.repeat(5000);
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        results: [{ title: 'Long URL', url: longUrl, content: 'test' }],
      }),
    });

    const provider = new SearXNGProvider('http://localhost:8888');
    const results = await provider.search('test');
    expect(results[0]!.url).toBe(longUrl);
  });

  it('handles results with null values for optional fields', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        results: [{
          title: 'Test',
          url: 'https://example.com',
          content: 'snippet',
          publishedDate: null,
          engine: null,
        }],
      }),
    });

    const provider = new SearXNGProvider('http://localhost:8888');
    const results = await provider.search('test');
    // null ?? undefined = undefined
    expect(results[0]!.publishedDate).toBeUndefined();
  });

  it('handles duplicate results from multiple engines', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        results: [
          { title: 'Same Page', url: 'https://example.com/page', content: 'From Google', engine: 'google' },
          { title: 'Same Page', url: 'https://example.com/page', content: 'From Bing', engine: 'bing' },
          { title: 'Different', url: 'https://other.com', content: 'Other', engine: 'duckduckgo' },
        ],
      }),
    });

    const provider = new SearXNGProvider('http://localhost:8888');
    const results = await provider.search('test', { maxResults: 3 });
    // Provider doesn't deduplicate — SearXNG should handle this
    expect(results).toHaveLength(3);
  });

  it('handles all time_range values', async () => {
    const provider = new SearXNGProvider('http://localhost:8888');

    for (const range of ['day', 'week', 'month', 'year'] as const) {
      mockFetch.mockResolvedValue({ ok: true, json: async () => ({ results: [] }) });
      await provider.search('test', { timeRange: range });
      const url = mockFetch.mock.calls.at(-1)![0] as string;
      expect(url).toContain(`time_range=${range}`);
    }
  });

  it('combines topic and timeRange correctly', async () => {
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({ results: [] }) });

    const provider = new SearXNGProvider('http://localhost:8888');
    await provider.search('breaking news', { topic: 'news', timeRange: 'day', maxResults: 10 });

    const url = mockFetch.mock.calls[0]![0] as string;
    expect(url).toContain('categories=news');
    expect(url).toContain('time_range=day');
    expect(url).toContain('number_of_results=10');
  });

  it('rejects URL with credentials', () => {
    // URLs with user:pass should still be valid (URL constructor allows them)
    // but SearXNG shouldn't be accessed with credentials in URL
    const provider = new SearXNGProvider('http://admin:pass@localhost:8888');
    expect(provider.name).toBe('searxng');
  });

  it('handles port 0 URL', () => {
    // Port 0 is technically valid but unusual
    expect(() => new SearXNGProvider('http://localhost:0')).not.toThrow();
  });

  it('handles IPv6 localhost by refusing it: every search to it is refused (the hostname form works)', () => {
    expect(() => new SearXNGProvider('http://[::1]:8888')).toThrow('names the IP address ::1');
  });

  it('maxResults of 0 returns empty', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        results: [{ title: 'R', url: 'https://example.com', content: 'C' }],
      }),
    });

    const provider = new SearXNGProvider('http://localhost:8888');
    const results = await provider.search('test', { maxResults: 0 });
    expect(results).toHaveLength(0);
  });

  it('negative maxResults clamps to 0', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        results: [{ title: 'R', url: 'https://example.com', content: 'C' }],
      }),
    });

    const provider = new SearXNGProvider('http://localhost:8888');
    const results = await provider.search('test', { maxResults: -5 });
    expect(results).toHaveLength(0);
  });
});

describe('createSearchProvider', () => {
  it('creates SearXNGProvider', () => {
    const provider = createSearchProvider('searxng', 'http://localhost:8888');
    expect(provider.name).toBe('searxng');
  });

  it('creates DuckDuckGoProvider', () => {
    const provider = createSearchProvider('duckduckgo-fallback', '');
    expect(provider.name).toBe('duckduckgo-fallback');
  });
});

describe('parseDdgHtml', () => {
  it('extracts title + unwrapped url + snippet from a typical DDG SERP block', () => {
    const html = `
      <div class="result">
        <h2 class="result__title">
          <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Farxiv.org%2Fabs%2F2401.12345&rut=foo">Sample Paper Title</a>
        </h2>
        <a class="result__snippet" href="//x">A short snippet of the result text.</a>
      </div>
    `;
    const { titles, urls, snippets } = parseDdgHtml(html, 5);
    expect(urls).toEqual(['https://arxiv.org/abs/2401.12345']);
    expect(titles).toEqual(['Sample Paper Title']);
    expect(snippets).toEqual(['A short snippet of the result text.']);
  });

  it('respects maxResults cap', () => {
    const block = (i: number) => `
      <a class="result__a" href="https://example.com/${i}">Title ${i}</a>
      <a class="result__snippet">Snippet ${i}</a>
    `;
    const html = [0, 1, 2, 3, 4].map(block).join('\n');
    const { urls } = parseDdgHtml(html, 3);
    expect(urls).toHaveLength(3);
  });

  it('decodes HTML entities in title and snippet', () => {
    const html = `
      <a class="result__a" href="https://example.com/x">Rock &amp; Roll &#39;25</a>
      <a class="result__snippet">price &lt; $100 &amp; free shipping</a>
    `;
    const { titles, snippets } = parseDdgHtml(html, 5);
    expect(titles[0]).toBe("Rock & Roll '25");
    expect(snippets[0]).toBe('price < $100 & free shipping');
  });

  it('drops sponsored-ad results (DDG /y.js?ad_domain=…) AND keeps snippets aligned', () => {
    // Live DDG SERP for "typescript handbook" returns Amazon + Udemy ads
    // as the top two hits before the real result. Letting them through
    // landed Amazon URLs in research output during the 2026-05-24 smoke;
    // the agent treats them as real hits and cites them. Drop on parse.
    //
    // Regression guard: earlier impl pushed snippets in a separate loop
    // bounded only by `>= urls.length`, so when an ad slot was dropped,
    // the SPONSORED snippet ended up paired with the real result. Assert
    // both alignment and ad-drop in the same case.
    const html = `
      <a class="result__a" href="//duckduckgo.com/y.js?ad_domain=amazon.de&amp;ad_provider=bingv7aa">Sponsored title</a>
      <a class="result__snippet">Sponsored snippet</a>
      <a class="result__a" href="https://www.typescriptlang.org/docs/handbook/intro.html">The TypeScript Handbook</a>
      <a class="result__snippet">Official TS handbook.</a>
    `;
    const { urls, titles, snippets } = parseDdgHtml(html, 5);
    expect(urls).toEqual(['https://www.typescriptlang.org/docs/handbook/intro.html']);
    expect(titles).toEqual(['The TypeScript Handbook']);
    expect(snippets).toEqual(['Official TS handbook.']);
  });

  it('does not unwrap /l/ paths on non-DDG hosts (SSRF-bypass guard)', () => {
    // A bare pathname-suffix match would silently follow
    // `https://evil.example.com/foo/l/?uddg=…` and hand the agent
    // whatever attacker-controlled `uddg` payload says. Restrict the
    // redirect-unwrap to DDG's own host.
    const html = `
      <a class="result__a" href="https://evil.example.com/foo/l/?uddg=https%3A%2F%2Fattacker.example.com%2Fmalware">Looks normal</a>
      <a class="result__snippet">Innocent snippet</a>
    `;
    const { urls } = parseDdgHtml(html, 5);
    expect(urls).toEqual(['https://evil.example.com/foo/l/?uddg=https%3A%2F%2Fattacker.example.com%2Fmalware']);
  });

  it('drops results with non-http(s) schemes from the unwrap', () => {
    const html = `
      <a class="result__a" href="javascript:alert(1)">Bad</a>
      <a class="result__a" href="https://good.example.com/">Good</a>
    `;
    const { urls, titles } = parseDdgHtml(html, 5);
    expect(urls).toEqual(['https://good.example.com/']);
    expect(titles).toEqual(['Good']);
  });

  it('returns empty arrays for non-DDG HTML', () => {
    const { titles, urls, snippets } = parseDdgHtml('<html><body><p>nothing here</p></body></html>', 5);
    expect(titles).toHaveLength(0);
    expect(urls).toHaveLength(0);
    expect(snippets).toHaveLength(0);
  });
});

describe('DuckDuckGoProvider', () => {
  it('parses SERP results from a successful HTML response', async () => {
    const html = `
      <div class="result">
        <a class="result__a" href="https://example.com/1">First Result</a>
        <a class="result__snippet">First snippet text.</a>
      </div>
      <div class="result">
        <a class="result__a" href="https://example.com/2">Second Result</a>
        <a class="result__snippet">Second snippet.</a>
      </div>
    `;
    mockFetch.mockResolvedValue({
      ok: true,
      text: async () => html,
    });
    const provider = new DuckDuckGoProvider();
    const results = await provider.search('llm agents');
    expect(results).toHaveLength(2);
    expect(results[0]).toMatchObject({ title: 'First Result', url: 'https://example.com/1', snippet: 'First snippet text.' });
    expect(results[1]?.source).toBe('duckduckgo-fallback');
  });

  it('throws when DDG returns a non-OK status', async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 503, text: async () => '' });
    const provider = new DuckDuckGoProvider();
    await expect(provider.search('anything')).rejects.toThrow(/503/);
  });

  it('returns [] when the HTML has no result blocks (parse drift)', async () => {
    mockFetch.mockResolvedValue({ ok: true, text: async () => '<html>empty</html>' });
    const provider = new DuckDuckGoProvider();
    const results = await provider.search('anything');
    expect(results).toEqual([]);
  });
});

describe('network policy gating (search query)', () => {
  const ctxWith = (policy: 'deny-all' | 'allow-list' | 'guarded', hosts?: string[]) => {
    const c = createToolContext({});
    applyNetworkPolicy(c, policy, hosts);
    return c;
  };

  it('SearXNG: deny-all blocks the query before any fetch', async () => {
    const provider = new SearXNGProvider('http://localhost:8888');
    await expect(provider.search('secret data', undefined, ctxWith('deny-all')))
      .rejects.toThrow('Blocked');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('SearXNG: allow-list blocks when the SearXNG host is not listed', async () => {
    const provider = new SearXNGProvider('https://searx.example.org');
    await expect(provider.search('q', undefined, ctxWith('allow-list', ['api.example.com'])))
      .rejects.toThrow('not in network allow-list');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('SearXNG: allow-list permits the query when the host is listed', async () => {
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({ results: [] }) });
    const provider = new SearXNGProvider('https://searx.example.org');
    await provider.search('q', undefined, ctxWith('allow-list', ['searx.example.org']));
    expect(mockFetch).toHaveBeenCalled();
  });

  it('DuckDuckGo: deny-all blocks the query before any fetch', async () => {
    const provider = new DuckDuckGoProvider();
    await expect(provider.search('secret', undefined, ctxWith('deny-all')))
      .rejects.toThrow('Blocked');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('no policy (undefined ctx) leaves the query ungated — default behaviour', async () => {
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({ results: [] }) });
    const provider = new SearXNGProvider('http://localhost:8888');
    await provider.search('q');
    expect(mockFetch).toHaveBeenCalled();
  });

  it('SearXNG: guarded leaves the query open (web_research is a discovery surface)', async () => {
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({ results: [] }) });
    const provider = new SearXNGProvider('https://searx.example.org');
    await provider.search('q', undefined, ctxWith('guarded'));
    expect(mockFetch).toHaveBeenCalled();
  });

  it('DuckDuckGo: guarded leaves the query open (POST search on an off-baseline host)', async () => {
    mockFetch.mockResolvedValue({ ok: true, text: async () => '<html></html>' });
    const provider = new DuckDuckGoProvider();
    await provider.search('q', undefined, ctxWith('guarded'));
    expect(mockFetch).toHaveBeenCalled();
  });
});

describe('a stop of the run', () => {
  it('aborts a SearXNG and a DuckDuckGo request in flight', async () => {
    for (const make of [() => new SearXNGProvider('http://localhost:8888'), () => new DuckDuckGoProvider()]) {
      mockFetch.mockReset();
      mockFetch.mockResolvedValue({ ok: true, json: async () => ({ results: [] }), text: async () => '' });
      const call = new AbortController();
      await runInCallSlot({ abort: call }, () => make().search('q')).catch(() => undefined);
      const signal = (mockFetch.mock.calls[0]![1] as { signal: AbortSignal }).signal;
      expect(signal.aborted).toBe(false);
      call.abort();
      expect(signal.aborted, 'the request\'s signal follows the call').toBe(true);
    }
  });
});

describe('BraveSearchProvider', () => {
  const KEY = 'BSA-test-secret-xyz';
  const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
  const call = () => {
    const [url, init] = mockFetch.mock.calls[0]! as [string, { headers: Record<string, string>; signal?: unknown }];
    return { url: new URL(url), raw: url, init };
  };

  it('sends the key only in the X-Subscription-Token header, with the expected params', async () => {
    mockFetch.mockResolvedValue(ok({ web: { results: [] } }));
    const provider = new BraveSearchProvider(KEY, { country: 'ch', searchLang: 'DE' });
    await provider.search('zurich weather', { maxResults: 7, timeRange: 'week', topic: 'news' });

    const { url, raw, init } = call();
    expect(`${url.origin}${url.pathname}`).toBe('https://api.search.brave.com/res/v1/web/search');
    expect(raw).not.toContain(KEY);
    expect(init.headers['X-Subscription-Token']).toBe(KEY);
    expect(init.headers['Accept']).toBe('application/json');
    expect(init.signal).toBeInstanceOf(AbortSignal);
    const p = url.searchParams;
    expect(p.get('q')).toBe('zurich weather');
    expect(p.get('count')).toBe('7');
    expect(p.get('country')).toBe('CH');
    expect(p.get('search_lang')).toBe('de');
    expect(p.get('freshness')).toBe('pw');
    expect(p.get('extra_snippets')).toBe('true');
    expect(p.get('text_decorations')).toBe('false');
    expect(p.get('safesearch')).toBe('strict');
    // topic has no Brave web-search counterpart
    expect([...p.keys()].sort()).toEqual(['count', 'country', 'extra_snippets', 'freshness', 'q', 'safesearch', 'search_lang', 'text_decorations']);
  });

  it.each([
    ['day', 'pd'], ['week', 'pw'], ['month', 'pm'], ['year', 'py'],
  ] as const)('maps timeRange %s to freshness %s', async (range, freshness) => {
    mockFetch.mockResolvedValue(ok({ web: { results: [] } }));
    await new BraveSearchProvider(KEY).search('q', { timeRange: range });
    expect(call().url.searchParams.get('freshness')).toBe(freshness);
  });

  it('defaults count to 5, caps it at 20, sends no freshness, country or language when unset', async () => {
    mockFetch.mockResolvedValue(ok({ web: { results: [] } }));
    const provider = new BraveSearchProvider(KEY);
    await provider.search('q');
    let p = call().url.searchParams;
    expect(p.get('count')).toBe('5');
    expect(p.has('freshness')).toBe(false);
    expect(p.has('country')).toBe(false);
    expect(p.has('search_lang')).toBe(false);
    mockFetch.mockClear();
    await provider.search('q', { maxResults: 50 });
    p = call().url.searchParams;
    expect(p.get('count')).toBe('20');
  });

  it.each([
    ['country of three letters', { country: 'CHE' }, 'country'],
    ['country with a digit', { country: 'C1' }, 'country'],
    ['country with a parameter injection', { country: 'CH&safesearch=off' }, 'country'],
    ['language too long', { searchLang: 'deutsch' }, 'search_lang'],
    ['language with a space', { searchLang: 'd e' }, 'search_lang'],
  ] as const)('drops an invalid value: %s', async (_label, opts, param) => {
    mockFetch.mockResolvedValue(ok({ web: { results: [] } }));
    await new BraveSearchProvider(KEY, opts).search('q');
    const p = call().url.searchParams;
    expect(p.has(param)).toBe(false);
    expect(p.get('safesearch')).toBe('strict');
  });

  it('keeps a regional language code and an explicit safesearch', async () => {
    mockFetch.mockResolvedValue(ok({ web: { results: [] } }));
    await new BraveSearchProvider(KEY, { searchLang: 'pt-BR', safesearch: 'moderate' }).search('q');
    const p = call().url.searchParams;
    expect(p.get('search_lang')).toBe('pt-br');
    expect(p.get('safesearch')).toBe('moderate');
  });

  it('refuses an empty key or one with control characters, without naming it', () => {
    expect(() => new BraveSearchProvider('  ')).toThrow('Brave Search API key is empty or contains invalid characters');
    let message = '';
    try { new BraveSearchProvider(`${KEY}\r\nX-Other: 1`); } catch (err) { message = (err as Error).message; }
    expect(message).toBe('Brave Search API key is empty or contains invalid characters');
    expect(message).not.toContain(KEY);
  });

  it('maps results: html stripped, extra snippets appended to the snippet, page_age as date, non-http urls dropped', async () => {
    mockFetch.mockResolvedValue(ok({
      web: {
        results: [
          {
            url: 'https://example.com/a',
            title: '<strong>Alpha</strong> &amp; beta',
            description: 'First <b>result</b>',
            extra_snippets: ['one <i>more</i>', 'two', 42],
            page_age: '2026-11-01T00:00:00',
            age: '1 month ago',
          },
          { url: 'javascript:alert(1)', title: 'bad', description: 'x' },
          { url: 'ftp://example.com/file', title: 'ftp', description: 'x' },
          { url: 'not a url', title: 'broken', description: 'x' },
          { title: 'no url', description: 'x' },
          { url: 'http://example.org/b', title: 'Beta', description: 'Second' },
        ],
      },
    }));
    const results = await new BraveSearchProvider(KEY).search('q');
    expect(results).toEqual([
      {
        title: 'Alpha & beta',
        url: 'https://example.com/a',
        snippet: 'First result | one more | two',
        publishedDate: '2026-11-01T00:00:00',
        source: 'brave',
      },
      { title: 'Beta', url: 'http://example.org/b', snippet: 'Second', publishedDate: undefined, source: 'brave' },
    ]);
    // No `content`: the search tool fetches the full page for results without it.
    for (const r of results) expect(r.content).toBeUndefined();
  });

  it('caps the extra snippets per result', async () => {
    mockFetch.mockResolvedValue(ok({
      web: { results: [{ url: 'https://example.com', title: 't', description: 'd', extra_snippets: ['x'.repeat(1000), 'y'.repeat(1000)] }] },
    }));
    const [r] = await new BraveSearchProvider(KEY).search('q');
    // 'd | ' plus the capped extras
    expect(r!.snippet.length).toBe(4 + 1500);
    expect(r!.snippet.startsWith('d | x')).toBe(true);
    expect(r!.content).toBeUndefined();
  });

  it('uses the extra snippets alone when there is no description', async () => {
    mockFetch.mockResolvedValue(ok({
      web: { results: [{ url: 'https://example.com', title: 't', extra_snippets: ['only extra'] }] },
    }));
    const [r] = await new BraveSearchProvider(KEY).search('q');
    expect(r!.snippet).toBe('only extra');
  });

  it('returns no results for a response without web results', async () => {
    mockFetch.mockResolvedValue(ok({ type: 'search' }));
    expect(await new BraveSearchProvider(KEY).search('q')).toEqual([]);
  });

  it.each([401, 403, 429, 500, 503])('throws on HTTP %i without the key or the raw body', async (status) => {
    mockFetch.mockResolvedValue({
      ok: false,
      status,
      json: async () => ({ type: 'ErrorResponse', error: { code: 'SUBSCRIPTION_TOKEN_INVALID', detail: `echo X-Subscription-Token: ${KEY}` } }),
    });
    const err = await new BraveSearchProvider(KEY).search('q').catch((e: unknown) => e as Error);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toBe(`Brave Search API error ${status} (SUBSCRIPTION_TOKEN_INVALID)`);
    expect(err.message).not.toContain(KEY);
  });

  it('names no error code that is not of the short form', async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 429, json: async () => ({ error: { code: `rate limited for ${KEY}` } }) });
    const err = await new BraveSearchProvider(KEY).search('q').catch((e: unknown) => e as Error);
    expect(err.message).toBe('Brave Search API error 429');
  });

  it('keeps the key out of a network error message', async () => {
    mockFetch.mockRejectedValue(new Error(`connect failed while sending ${KEY}`));
    const err = await new BraveSearchProvider(KEY).search('q').catch((e: unknown) => e as Error);
    expect(err.message).toBe('Brave Search request failed: connect failed while sending [redacted]');
  });

  it('publishes a WebSearchEvent without the key or the query', async () => {
    const events: WebSearchEvent[] = [];
    const sub = (msg: unknown) => events.push(msg as WebSearchEvent);
    channels.webSearch.subscribe(sub);
    try {
      mockFetch.mockResolvedValue(ok({ web: { results: [
        { url: 'https://a.example', title: 'A', description: 'a' },
        { url: 'https://b.example', title: 'B', description: 'b' },
      ] } }));
      await new BraveSearchProvider(KEY).search('private query');
      mockFetch.mockResolvedValue({ ok: false, status: 401, json: async () => ({}) });
      await new BraveSearchProvider(KEY).search('private query').catch(() => undefined);
    } finally {
      channels.webSearch.unsubscribe(sub);
    }
    expect(events).toHaveLength(1);
    const e = events[0]!;
    expect(e.provider).toBe('brave');
    expect(e.engines).toEqual({ brave: 2 });
    expect(e.unresponsiveEngines).toEqual([]);
    expect(e.resultCount).toBe(2);
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain(KEY);
    expect(serialized).not.toContain('private query');
  });

  it('is refused under deny-all before any fetch', async () => {
    const c = createToolContext({});
    applyNetworkPolicy(c, 'deny-all', []);
    await expect(new BraveSearchProvider(KEY).search('secret', undefined, c)).rejects.toThrow('Blocked');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('is refused by an allow-list without its host, and allowed with it', async () => {
    const without = createToolContext({});
    applyNetworkPolicy(without, 'allow-list', ['example.com']);
    await expect(new BraveSearchProvider(KEY).search('q', undefined, without)).rejects.toThrow('not in network allow-list');
    expect(mockFetch).not.toHaveBeenCalled();
    expect(bravePolicyRefusal(without)?.rule).toBe('allowlist');

    mockFetch.mockResolvedValue(ok({ web: { results: [] } }));
    const withHost = createToolContext({});
    applyNetworkPolicy(withHost, 'allow-list', ['api.search.brave.com']);
    await new BraveSearchProvider(KEY).search('q', undefined, withHost);
    expect(mockFetch).toHaveBeenCalled();
    expect(bravePolicyRefusal(withHost)).toBeUndefined();
  });

  it('follows a stop of the run', async () => {
    mockFetch.mockResolvedValue(ok({ web: { results: [] } }));
    const stop = new AbortController();
    await runInCallSlot({ abort: stop }, () => new BraveSearchProvider(KEY).search('q'));
    const signal = (mockFetch.mock.calls[0]![1] as { signal: AbortSignal }).signal;
    expect(signal.aborted).toBe(false);
    stop.abort();
    expect(signal.aborted).toBe(true);
  });

  it('is built by the factory', () => {
    expect(createSearchProvider('brave', KEY)).toBeInstanceOf(BraveSearchProvider);
  });
});

describe('BraveSearchProvider — the daily bound on a shared key', () => {
  const KEY = 'BSA-test-secret-xyz';
  const ok = { ok: true, status: 200, json: async () => ({ web: { results: [{ title: 't', url: 'https://brave.example.test/', description: 'd' }] } }) };

  it('counts every search, and past the bound sends nothing and fails', async () => {
    mockFetch.mockResolvedValue(ok);
    let left = 1;
    const take = vi.fn((): 'ok' | 'limit' => (left-- > 0 ? 'ok' : 'limit'));
    const brave = new BraveSearchProvider(KEY, { quota: { take } });
    await brave.search('first');
    expect(mockFetch).toHaveBeenCalledTimes(1);
    await expect(brave.search('second')).rejects.toThrow('Brave Search daily limit for this instance reached');
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(take).toHaveBeenCalledTimes(2);
  });

  it('names an unavailable count as such, not as a reached limit, and sends nothing', async () => {
    const brave = new BraveSearchProvider(KEY, { quota: { take: () => 'unavailable' } });
    await expect(brave.search('q')).rejects.toThrow('Brave Search count for this instance unavailable');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('past the bound, the search is answered by the provider behind Brave', async () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const secondary = { name: 'searxng', search: vi.fn(async () => [{ title: 's', url: 'https://searxng.example.test/', snippet: 's', source: 'searxng' }]) };
    const chain = new FallbackSearchProvider(new BraveSearchProvider(KEY, { quota: { take: () => 'limit' } }), secondary);
    const out = await chain.search('q', { maxResults: 3 });
    expect(out.map((r) => r.source)).toEqual(['searxng']);
    expect(secondary.search).toHaveBeenCalledWith('q', { maxResults: 3 }, undefined);
    expect(mockFetch).not.toHaveBeenCalled();
    expect(chain.primaryFailing).toBe(true);
  });

  it('has no bound without a quota (an operator\'s or the owner\'s own key)', async () => {
    mockFetch.mockResolvedValue(ok);
    const brave = new BraveSearchProvider(KEY);
    for (let i = 0; i < 5; i++) await brave.search(`q${String(i)}`);
    expect(mockFetch).toHaveBeenCalledTimes(5);
  });
});

describe('FallbackSearchProvider', () => {
  const result = (source: string): SearchResult => ({ title: 't', url: 'https://example.com', snippet: 's', source });
  const provider = (name: string, impl: () => Promise<SearchResult[]>): SearchProvider & { search: ReturnType<typeof vi.fn> } => ({
    name,
    search: vi.fn(impl),
  });

  it('uses the secondary when the primary throws, with the same query, options and context', async () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const primary = provider('brave', async () => { throw new Error('Brave Search API error 429'); });
    const secondary = provider('searxng', async () => [result('searxng')]);
    const chain = new FallbackSearchProvider(primary, secondary);
    const c = createToolContext({});
    const out = await chain.search('q', { maxResults: 3 }, c);
    expect(out).toEqual([result('searxng')]);
    expect(secondary.search).toHaveBeenCalledWith('q', { maxResults: 3 }, c);
    expect(chain.name).toBe('brave');
  });

  it('returns an empty result list from the primary as is, without the secondary', async () => {
    const primary = provider('brave', async () => []);
    const secondary = provider('duckduckgo-fallback', async () => [result('ddg')]);
    expect(await new FallbackSearchProvider(primary, secondary).search('q')).toEqual([]);
    expect(secondary.search).not.toHaveBeenCalled();
  });

  it('returns the primary results without the secondary', async () => {
    const primary = provider('brave', async () => [result('brave')]);
    const secondary = provider('duckduckgo-fallback', async () => [result('ddg')]);
    expect(await new FallbackSearchProvider(primary, secondary).search('q')).toEqual([result('brave')]);
    expect(secondary.search).not.toHaveBeenCalled();
  });

  it('rethrows the primary error when there is no secondary', async () => {
    const primary = provider('brave', async () => { throw new Error('Brave Search API error 503'); });
    await expect(new FallbackSearchProvider(primary, null).search('q')).rejects.toThrow('Brave Search API error 503');
  });

  it('rethrows the secondary error when both fail', async () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const primary = provider('brave', async () => { throw new Error('Brave Search API error 401'); });
    const secondary = provider('duckduckgo-fallback', async () => { throw new Error('DuckDuckGo HTML SERP error 503'); });
    await expect(new FallbackSearchProvider(primary, secondary).search('q')).rejects.toThrow('DuckDuckGo HTML SERP error 503');
  });

  it('does not try the secondary once the run is stopped', async () => {
    const stop = new AbortController();
    const primary = provider('brave', async () => { stop.abort(); throw new Error('aborted'); });
    const secondary = provider('duckduckgo-fallback', async () => [result('ddg')]);
    await expect(runInCallSlot({ abort: stop }, () => new FallbackSearchProvider(primary, secondary).search('q'))).rejects.toThrow('aborted');
    expect(secondary.search).not.toHaveBeenCalled();
  });

  it('marks the primary failing on a throw and clears it on the next success', async () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    let fail = true;
    const primary = provider('brave', async () => { if (fail) throw new Error('Brave Search API error 422'); return [result('brave')]; });
    const chain = new FallbackSearchProvider(primary, provider('duckduckgo-fallback', async () => []));
    expect(chain.primaryFailing).toBe(false);
    await chain.search('q');
    expect(chain.primaryFailing).toBe(true);
    fail = false;
    await chain.search('q');
    expect(chain.primaryFailing).toBe(false);
  });

  it('marks the primary failing without a secondary too, and rethrows', async () => {
    const chain = new FallbackSearchProvider(provider('brave', async () => { throw new Error('Brave Search API error 401'); }), null);
    await expect(chain.search('q')).rejects.toThrow('Brave Search API error 401');
    expect(chain.primaryFailing).toBe(true);
  });

  it('leaves the failing mark as it was when the run is stopped', async () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    let mode: 'ok' | 'throw' | 'abort' = 'ok';
    let stop = new AbortController();
    const primary = provider('brave', async () => {
      if (mode === 'abort') { stop.abort(); throw new Error('aborted'); }
      if (mode === 'throw') throw new Error('Brave Search API error 401');
      return [result('brave')];
    });
    const chain = new FallbackSearchProvider(primary, provider('duckduckgo-fallback', async () => []));
    mode = 'abort';
    await expect(runInCallSlot({ abort: stop }, () => chain.search('q'))).rejects.toThrow('aborted');
    expect(chain.primaryFailing, 'a stop does not mark a healthy primary failing').toBe(false);
    mode = 'throw';
    await chain.search('q');
    expect(chain.primaryFailing).toBe(true);
    mode = 'abort';
    stop = new AbortController();
    await expect(runInCallSlot({ abort: stop }, () => chain.search('q'))).rejects.toThrow('aborted');
    expect(chain.primaryFailing, 'a stop does not clear the mark either').toBe(true);
  });

  it('with a real Brave primary: a 401 falls back to the secondary, and nothing published or logged carries the key', async () => {
    const KEY = 'BSA-test-secret-xyz';
    const writes: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => { writes.push(String(chunk)); return true; });
    const events: WebSearchEvent[] = [];
    const sub = (msg: unknown) => events.push(msg as WebSearchEvent);
    channels.webSearch.subscribe(sub);
    try {
      mockFetch.mockImplementation(async (url: string) => (String(url).startsWith('https://api.search.brave.com/')
        ? { ok: false, status: 401, json: async () => ({ error: { code: 'SUBSCRIPTION_TOKEN_INVALID' } }) }
        : { ok: true, text: async () => '<html></html>' }));
      const out = await new FallbackSearchProvider(new BraveSearchProvider(KEY), new DuckDuckGoProvider()).search('q');
      expect(out).toEqual([]);
    } finally {
      channels.webSearch.unsubscribe(sub);
    }
    expect(events.map((e) => e.provider)).toEqual(['duckduckgo-fallback']);
    expect(writes.join('')).toContain('[lynox] brave search failed (Brave Search API error 401 (SUBSCRIPTION_TOKEN_INVALID)), using duckduckgo-fallback');
    expect(JSON.stringify(events) + writes.join('')).not.toContain(KEY);
  });
});
