import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Engine } from './engine.js';
import { reloadConfig } from './config.js';
import type { LynoxConfig } from '../types/index.js';
import { BraveSearchProvider, DuckDuckGoProvider, FallbackSearchProvider, SearXNGProvider } from '../integrations/search/search-provider.js';
import { MANAGED_BRAVE_DAILY_SEARCHES } from '../integrations/search/daily-quota.js';

const KEY = 'BSA-test-secret-xyz';
const ENV_NAMES = ['LYNOX_DATA_DIR', 'SEARXNG_URL', 'BRAVE_SEARCH_API_KEY', 'LYNOX_SEARCH_COUNTRY', 'LYNOX_SEARCH_LANG', 'LYNOX_NETWORK_POLICY', 'LYNOX_MANAGED_BRAVE_SEARCH_API_KEY'] as const;

/** Which search provider the boot registers, with and without a Brave key. */
describe('Engine boot — Brave Search', () => {
  const dirs: string[] = [];
  const engines: Engine[] = [];
  const prev = Object.fromEntries(ENV_NAMES.map((k) => [k, process.env[k]])) as Record<(typeof ENV_NAMES)[number], string | undefined>;

  afterEach(async () => {
    for (const e of engines) { try { await e.shutdown(); } catch { /* best effort */ } }
    engines.length = 0;
    for (const k of ENV_NAMES) {
      const v = prev[k];
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
    dirs.length = 0;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    reloadConfig();
  });

  async function boot(env: { brave?: string; managed?: string; searxng?: string; country?: string; lang?: string; quotaSpentToday?: boolean }): Promise<{ engine: Engine; fetchMock: ReturnType<typeof vi.fn>; stderr: string }> {
    const dir = mkdtempSync(join(tmpdir(), 'lynox-brave-boot-'));
    dirs.push(dir);
    process.env['LYNOX_DATA_DIR'] = dir;
    const set = (k: string, v: string | undefined): void => { if (v === undefined) delete process.env[k]; else process.env[k] = v; };
    set('BRAVE_SEARCH_API_KEY', env.brave);
    set('LYNOX_MANAGED_BRAVE_SEARCH_API_KEY', env.managed);
    if (env.quotaSpentToday === true) {
      writeFileSync(join(dir, 'search-quota.json'), JSON.stringify({ day: new Date().toISOString().slice(0, 10), count: MANAGED_BRAVE_DAILY_SEARCHES }));
    }
    set('SEARXNG_URL', env.searxng);
    set('LYNOX_SEARCH_COUNTRY', env.country);
    set('LYNOX_SEARCH_LANG', env.lang);
    reloadConfig();
    const fetchMock = vi.fn(async (input: unknown) => {
      const url = String(input instanceof URL ? input.href : input);
      if (url.endsWith('/healthz')) return new Response('OK', { status: 200 });
      if (url.startsWith('https://api.search.brave.com/')) return new Response(JSON.stringify({ web: { results: [] } }), { status: 200 });
      return new Response('', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);
    const writes: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => { writes.push(String(chunk)); return true; });
    const engine = new Engine({} as LynoxConfig);
    engines.push(engine);
    await engine.init();
    return { engine, fetchMock, stderr: writes.join('') };
  }

  const chainOf = (engine: Engine): FallbackSearchProvider => {
    const provider = engine.getSearchProvider();
    expect(provider).toBeInstanceOf(FallbackSearchProvider);
    return provider as FallbackSearchProvider;
  };

  it('with a key and no SearXNG: Brave first, the DuckDuckGo fallback behind it, counted as configured', async () => {
    const { engine, stderr } = await boot({ brave: KEY });
    expect(engine.getWebSearchStatus()).toBe('configured');
    const chain = chainOf(engine);
    expect(chain.name).toBe('brave');
    expect(chain.primary).toBeInstanceOf(BraveSearchProvider);
    expect(chain.secondary).toBeInstanceOf(DuckDuckGoProvider);
    expect(stderr).not.toContain(KEY);
  });

  const braveCalls = (fetchMock: ReturnType<typeof vi.fn>): number =>
    fetchMock.mock.calls.filter((c) => String(c[0] instanceof URL ? c[0].href : c[0]).startsWith('https://api.search.brave.com/')).length;

  it('on lynox\'s managed key, the day\'s spent bound holds: Brave is not called', async () => {
    const { engine, fetchMock } = await boot({ managed: KEY, quotaSpentToday: true });
    const chain = chainOf(engine);
    expect(chain.primary).toBeInstanceOf(BraveSearchProvider);
    await expect(chain.primary.search('q')).rejects.toThrow('Brave Search daily limit for this instance reached');
    expect(braveCalls(fetchMock)).toBe(0);
  });

  it('on an operator\'s own key, the same count file binds nothing: Brave is called', async () => {
    const { engine, fetchMock } = await boot({ brave: KEY, quotaSpentToday: true });
    await chainOf(engine).primary.search('q');
    expect(braveCalls(fetchMock)).toBe(1);
  });

  it('with a key and a healthy SearXNG: Brave first, SearXNG behind it', async () => {
    const { engine } = await boot({ brave: KEY, searxng: 'http://localhost:18080' });
    expect(engine.getWebSearchStatus()).toBe('configured');
    const chain = chainOf(engine);
    expect(chain.primary).toBeInstanceOf(BraveSearchProvider);
    expect(chain.secondary).toBeInstanceOf(SearXNGProvider);
  });

  it('without a key: SearXNG alone, as before', async () => {
    const { engine } = await boot({ searxng: 'http://localhost:18080' });
    expect(engine.getWebSearchStatus()).toBe('configured');
    expect(engine.getSearchProvider()).toBeInstanceOf(SearXNGProvider);
  });

  it('without a key and without SearXNG: the DuckDuckGo fallback, as before', async () => {
    const { engine } = await boot({});
    expect(engine.getWebSearchStatus()).toBe('fallback');
    expect(engine.getSearchProvider()).toBeInstanceOf(DuckDuckGoProvider);
  });

  it('with a key the provider rejects: the boot falls back and does not run Brave', async () => {
    const { engine, stderr } = await boot({ brave: 'not a key' });
    expect(engine.getWebSearchStatus()).toBe('fallback');
    expect(engine.getSearchProvider()).toBeInstanceOf(DuckDuckGoProvider);
    expect(stderr).toContain('[lynox] Brave Search init failed: Brave Search API key is empty or contains invalid characters');
    expect(stderr).not.toContain('not a key');
  });

  it('passes country and language from the environment, and none when unset', async () => {
    const withLocale = await boot({ brave: KEY, country: 'ch', lang: 'de' });
    await withLocale.engine.getSearchProvider()!.search('q');
    const sent = withLocale.fetchMock.mock.calls.map((c) => String(c[0])).find((u) => u.startsWith('https://api.search.brave.com/'));
    expect(sent).toBeDefined();
    const params = new URL(sent!).searchParams;
    expect(params.get('country')).toBe('CH');
    expect(params.get('search_lang')).toBe('de');
    expect(sent).not.toContain(KEY);

    const without = await boot({ brave: KEY });
    await without.engine.getSearchProvider()!.search('q');
    const sent2 = without.fetchMock.mock.calls.map((c) => String(c[0])).find((u) => u.startsWith('https://api.search.brave.com/'));
    const params2 = new URL(sent2!).searchParams;
    expect(params2.has('country')).toBe(false);
    expect(params2.has('search_lang')).toBe(false);
  });
});
