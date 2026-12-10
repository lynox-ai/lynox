import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { webSearchPromptCase, webSearchPromptSuffix, webSearchPromptSuffixFor } from './web-search-prompt.js';
import type { WebSearchState } from './web-search-prompt.js';
import { applyEnforceHttps, applyNetworkPolicy, createToolContext } from './tool-context.js';
import type { ToolContext } from './tool-context.js';
import { BraveSearchProvider, DuckDuckGoProvider, FallbackSearchProvider, SearXNGProvider, policyRefusalCode } from '../integrations/search/search-provider.js';
import {
  NO_WEB_SEARCH_PROMPT_SUFFIX,
  WEB_SEARCH_FALLBACK_PROMPT_SUFFIX,
  policyBlocksSearchPromptSuffix,
  webSearchFallbackSearxngRefusedPromptSuffix,
  webSearchFallbackSearxngAfterRestartPromptSuffix,
} from './prompts.js';

const SEARXNG = 'https://searxng.example.com';
const boot = (code: string) => ({ url: SEARXNG, code });

const ctx = (setup: (c: ToolContext) => void): ToolContext => {
  const c = createToolContext({});
  setup(c);
  return c;
};

describe('which web-search suffix a session gets', () => {
  const allowAll = ctx(() => {});
  const denyAll = ctx((c) => applyNetworkPolicy(c, 'deny-all', []));
  const listWithout = ctx((c) => applyNetworkPolicy(c, 'allow-list', ['searxng']));
  const listWith = ctx((c) => applyNetworkPolicy(c, 'allow-list', ['html.duckduckgo.com']));
  const listSearxngOnly = ctx((c) => applyNetworkPolicy(c, 'allow-list', ['searxng.example.com']));
  const https = ctx((c) => applyEnforceHttps(c, true));
  const guarded = ctx((c) => applyNetworkPolicy(c, 'guarded', []));
  const blocked = (restartHelps: boolean) => ({ kind: 'policy-blocks-search', restartHelps });

  it.each([
    ['SearXNG used', 'configured', null, denyAll, null],
    ['no web_research', 'none', null, allowAll, { kind: 'none' }],
    ['fallback, nothing refused', 'fallback', null, allowAll, { kind: 'fallback' }],
    ['fallback refused by deny-all, with no SearXNG', 'fallback', null, denyAll, blocked(false)],
    ['fallback refused by deny-all, SearXNG refused too', 'fallback', boot('policy-deny'), denyAll, blocked(false)],
    ['fallback not on the allow-list', 'fallback', boot('policy-allowlist'), listWithout, blocked(false)],
    ['fallback not on the allow-list, SearXNG is now: a restart could use it', 'fallback', boot('policy-allowlist'), listSearxngOnly, blocked(true)],
    ['SearXNG not on the allow-list, fallback is', 'fallback', boot('policy-allowlist'), listWith, { kind: 'fallback-searxng-refused', rule: 'policy-allowlist' }],
    ['SearXNG over http under enforce_https, fallback is https', 'fallback', { url: 'http://searxng.example.com', code: 'policy-https' }, https, { kind: 'fallback-searxng-refused', rule: 'policy-https' }],
    ['SearXNG refused for its URL, not by policy', 'fallback', boot('private-ip'), allowAll, { kind: 'fallback' }],
    ['fallback under guarded (search is discovery, open)', 'fallback', null, guarded, { kind: 'fallback' }],
  ] as const)('%s', (_name, status, refusal, c, expected) => {
    expect(webSearchPromptCase(status, refusal, c, null, refusal?.url ?? null)).toEqual(expected);
  });

  it('follows a policy changed on the context after boot', () => {
    const c = ctx(() => {});
    expect(webSearchPromptCase('fallback', null, c, null, null)).toEqual({ kind: 'fallback' });
    applyNetworkPolicy(c, 'deny-all', []);
    expect(webSearchPromptCase('fallback', null, c, null, null)).toEqual(blocked(false));
  });

  it('checks a SearXNG in use against the policy of the moment: refused, no search goes out', () => {
    const c = ctx(() => {});
    const searxng = new SearXNGProvider(SEARXNG);
    expect(webSearchPromptCase('configured', null, c, searxng, SEARXNG)).toBeNull();
    applyNetworkPolicy(c, 'deny-all', []);
    expect(webSearchPromptCase('configured', null, c, searxng, SEARXNG)).toEqual(blocked(false));
    applyNetworkPolicy(c, 'allow-list', ['searxng.example.com']);
    expect(webSearchPromptCase('configured', null, c, searxng, SEARXNG)).toBeNull();
    // The fallback is allowed: a restart would register it.
    applyNetworkPolicy(c, 'allow-list', ['html.duckduckgo.com']);
    expect(webSearchPromptCase('configured', null, c, searxng, SEARXNG)).toEqual(blocked(true));
    // A provider that is not SearXNG is not read as one.
    expect(webSearchPromptCase('configured', null, c, new DuckDuckGoProvider(), SEARXNG)).toBeNull();
  });

  it('reads Brave and then its secondary against the policy of the moment', () => {
    const brave = new BraveSearchProvider('BSA-test-secret-xyz');
    const withDdg = new FallbackSearchProvider(brave, new DuckDuckGoProvider());
    const withSearxng = new FallbackSearchProvider(brave, new SearXNGProvider(SEARXNG));
    const c = ctx(() => {});
    // Brave allowed: full quality, whatever sits behind it.
    expect(webSearchPromptCase('configured', null, c, withDdg, null)).toBeNull();
    expect(webSearchPromptCase('configured', null, c, withSearxng, SEARXNG)).toBeNull();
    applyNetworkPolicy(c, 'allow-list', ['api.search.brave.com']);
    expect(webSearchPromptCase('configured', null, c, withDdg, null)).toBeNull();
    // Brave refused, SearXNG behind it allowed: still full quality.
    applyNetworkPolicy(c, 'allow-list', ['searxng.example.com']);
    expect(webSearchPromptCase('configured', null, c, withSearxng, SEARXNG)).toBeNull();
    // Brave refused, the fallback behind it allowed: the fallback suffix.
    applyNetworkPolicy(c, 'allow-list', ['html.duckduckgo.com']);
    expect(webSearchPromptCase('configured', null, c, withDdg, null)).toEqual({ kind: 'fallback' });
    // Both refused: no search goes out.
    applyNetworkPolicy(c, 'deny-all', []);
    expect(webSearchPromptCase('configured', null, c, withDdg, null)).toEqual(blocked(false));
    expect(webSearchPromptCase('configured', null, c, withSearxng, SEARXNG)).toEqual(blocked(false));
    expect(webSearchPromptCase('configured', null, c, new FallbackSearchProvider(brave, null), null)).toEqual(blocked(false));
    // A SearXNG a restart would add, allowed now, while the fallback stands behind Brave.
    applyNetworkPolicy(c, 'allow-list', ['searxng.example.com']);
    expect(webSearchPromptCase('configured', null, c, withDdg, SEARXNG)).toEqual(blocked(true));
    // Brave and SearXNG refused, the fallback allowed: a restart puts the fallback behind Brave.
    applyNetworkPolicy(c, 'allow-list', ['html.duckduckgo.com']);
    expect(webSearchPromptCase('configured', null, c, withSearxng, SEARXNG)).toEqual(blocked(true));
  });

  it('follows the secondary while Brave fails, and Brave again once it answers', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    let braveFails = true;
    const brave = new BraveSearchProvider('BSA-test-secret-xyz');
    vi.spyOn(brave, 'search').mockImplementation(async () => { if (braveFails) throw new Error('Brave Search API error 422'); return []; });
    const searxng = new SearXNGProvider(SEARXNG);
    vi.spyOn(searxng, 'search').mockResolvedValue([]);
    const ddg = new DuckDuckGoProvider();
    vi.spyOn(ddg, 'search').mockResolvedValue([]);
    const withDdg = new FallbackSearchProvider(brave, ddg);
    const withSearxng = new FallbackSearchProvider(brave, searxng);
    const lone = new FallbackSearchProvider(brave, null);
    const c = ctx(() => {});
    try {
      await withDdg.search('q');
      await withSearxng.search('q');
      await lone.search('q').catch(() => undefined);
      expect(webSearchPromptCase('configured', null, c, withDdg, null)).toEqual({ kind: 'fallback' });
      expect(webSearchPromptCase('configured', null, c, withSearxng, SEARXNG)).toBeNull();
      // Nothing behind a failing Brave: the tool reports each failure itself.
      expect(webSearchPromptCase('configured', null, c, lone, null)).toBeNull();
      // Failing and refused by the policy as well: the policy is the cause named.
      applyNetworkPolicy(c, 'deny-all', []);
      expect(webSearchPromptCase('configured', null, c, withDdg, null)).toEqual(blocked(false));
      applyNetworkPolicy(c, undefined, undefined);
      braveFails = false;
      await withDdg.search('q');
      expect(webSearchPromptCase('configured', null, c, withDdg, null)).toBeNull();
    } finally {
      stderr.mockRestore();
    }
  });

  it('says a SearXNG the boot refused is allowed now, once the rule no longer holds', () => {
    const c = ctx((x) => applyNetworkPolicy(x, 'allow-list', ['html.duckduckgo.com']));
    expect(webSearchPromptCase('fallback', boot('policy-allowlist'), c, null, SEARXNG)).toEqual({ kind: 'fallback-searxng-refused', rule: 'policy-allowlist' });
    applyNetworkPolicy(c, 'allow-list', ['html.duckduckgo.com', 'searxng.example.com']);
    expect(webSearchPromptCase('fallback', boot('policy-allowlist'), c, null, SEARXNG)).toEqual({ kind: 'fallback-searxng-after-restart' });
  });

  it('names a restart where the SearXNG it would use is allowed, whatever the boot found', () => {
    const onlyB = ctx((x) => applyNetworkPolicy(x, 'allow-list', ['b.example.com']));
    // SearXNG A in use, refused now with the fallback; the owner saved B, which is allowed.
    expect(webSearchPromptCase('configured', null, onlyB, new SearXNGProvider(SEARXNG), 'https://b.example.com')).toEqual(blocked(true));
    expect(webSearchPromptCase('configured', null, onlyB, new SearXNGProvider(SEARXNG), SEARXNG)).toEqual(blocked(false));
    expect(webSearchPromptCase('configured', null, onlyB, new SearXNGProvider(SEARXNG), null)).toEqual(blocked(false));
    // The fallback is refused, SearXNG was not reached at boot (no refusal) and is allowed now:
    // the settings allow it, and the text says this instance can use it after a restart, not that it answers.
    expect(webSearchPromptCase('fallback', null, onlyB, null, 'https://b.example.com')).toEqual(blocked(true));
    // A URL the boot would refuse for itself is not one a restart uses, and does not break the prompt.
    expect(webSearchPromptCase('fallback', null, onlyB, null, 'not a url')).toEqual(blocked(false));
    expect(webSearchPromptCase('fallback', boot('policy-allowlist'), ctx(() => {}), null, 'not a url')).toEqual({ kind: 'fallback' });
  });

  it('names SearXNG in the fallback text only where the boot refused it by policy', () => {
    // SearXNG was not reached at boot, or refused for its URL: the settings page reports no policy
    // refusal either, so the text makes no claim about SearXNG.
    expect(webSearchPromptCase('fallback', null, listWith, null, 'https://b.example.com')).toEqual({ kind: 'fallback' });
    expect(webSearchPromptCase('fallback', boot('private-ip'), listWith, null, 'https://b.example.com')).toEqual({ kind: 'fallback' });
  });

  it('judges the SearXNG URL a restart would use, and names the rule that refuses it now', () => {
    const c = ctx((x) => applyNetworkPolicy(x, 'allow-list', ['html.duckduckgo.com', 'new.example.com']));
    // The owner saved another URL since boot: that one is allowed.
    expect(webSearchPromptCase('fallback', boot('policy-allowlist'), c, null, 'https://new.example.com')).toEqual({ kind: 'fallback-searxng-after-restart' });
    // The URL is gone: a restart uses no SearXNG.
    expect(webSearchPromptCase('fallback', boot('policy-allowlist'), c, null, null)).toEqual({ kind: 'fallback' });
    // The allow-list rule is lifted, enforce_https now refuses the http URL.
    const h = ctx((x) => applyEnforceHttps(x, true));
    expect(webSearchPromptCase('fallback', boot('policy-allowlist'), h, null, 'http://searxng.example.com')).toEqual({ kind: 'fallback-searxng-refused', rule: 'policy-https' });
  });
});

describe('the code of a SearXNG refused by policy', () => {
  it('names the rule, or plain policy', () => {
    expect(policyRefusalCode({ rule: 'policy', message: '' })).toBe('policy');
    expect(policyRefusalCode({ rule: 'allowlist', message: '' })).toBe('policy-allowlist');
    expect(policyRefusalCode({ rule: 'https', message: '' })).toBe('policy-https');
    expect(policyRefusalCode({ rule: 'deny', message: '' })).toBe('policy-deny');
  });
});

describe('the suffix for each case', () => {
  it('maps every kind to its suffix, and a null case to no suffix', () => {
    expect(webSearchPromptSuffix(null, false)).toBe('');
    expect(webSearchPromptSuffix({ kind: 'none' }, false)).toBe(NO_WEB_SEARCH_PROMPT_SUFFIX);
    expect(webSearchPromptSuffix({ kind: 'fallback' }, false)).toBe(WEB_SEARCH_FALLBACK_PROMPT_SUFFIX);
    expect(webSearchPromptSuffix({ kind: 'policy-blocks-search', restartHelps: false }, true)).toBe(policyBlocksSearchPromptSuffix(true, false));
    expect(webSearchPromptSuffix({ kind: 'policy-blocks-search', restartHelps: true }, false)).toBe(policyBlocksSearchPromptSuffix(false, true));
    expect(webSearchPromptSuffix({ kind: 'fallback-searxng-refused', rule: 'policy-https' }, true)).toBe(webSearchFallbackSearxngRefusedPromptSuffix('policy-https', true));
    expect(webSearchPromptSuffix({ kind: 'fallback-searxng-after-restart' }, false)).toBe(webSearchFallbackSearxngAfterRestartPromptSuffix(false));
  });
});

describe('the suffix a session gets from the engine', () => {
  const engine = (over: Partial<WebSearchState>): WebSearchState => ({
    getWebSearchStatus: () => 'configured',
    getSearxngBootRefusal: () => null,
    getToolContext: () => ctx(() => {}),
    getSearchProvider: () => new SearXNGProvider(SEARXNG),
    getUserConfig: () => ({ searxng_url: SEARXNG }),
    ...over,
  });
  beforeEach(() => { vi.stubEnv('SEARXNG_URL', undefined); });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('reads the provider in use against the policy of the moment', () => {
    expect(webSearchPromptSuffixFor(engine({}), false)).toBe('');
    const denyAll = ctx((c) => applyNetworkPolicy(c, 'deny-all', []));
    expect(webSearchPromptSuffixFor(engine({ getToolContext: () => denyAll }), false)).toBe(policyBlocksSearchPromptSuffix(false, false));
  });

  it('reads the SearXNG URL a restart would use: env first, then config', () => {
    const c = ctx((x) => applyNetworkPolicy(x, 'allow-list', ['html.duckduckgo.com', 'env.example.com']));
    const fallback = engine({ getWebSearchStatus: () => 'fallback', getSearxngBootRefusal: () => boot('policy-allowlist'), getToolContext: () => c, getSearchProvider: () => new DuckDuckGoProvider() });
    expect(webSearchPromptSuffixFor(fallback, false)).toBe(webSearchFallbackSearxngRefusedPromptSuffix('policy-allowlist', false));
    vi.stubEnv('SEARXNG_URL', 'https://env.example.com');
    expect(webSearchPromptSuffixFor(fallback, false)).toBe(webSearchFallbackSearxngAfterRestartPromptSuffix(false));
  });
});

describe('the fallback suffix when SearXNG is allowed but not yet in use', () => {
  it('names the restart, not the setting, and keeps the rest of the fallback suffix', () => {
    for (const provisioned of [true, false]) {
      const text = webSearchFallbackSearxngAfterRestartPromptSuffix(provisioned);
      expect(text).toContain('now allow it, but lynox uses it only after a restart');
      expect(text).not.toContain('enabling SearXNG');
      expect(text.startsWith(WEB_SEARCH_FALLBACK_PROMPT_SUFFIX.slice(0, 200))).toBe(true);
    }
    expect(webSearchFallbackSearxngAfterRestartPromptSuffix(true)).toContain('add: "Only lynox can restart this hosted instance. The owner of this instance can ask lynox support at support@lynox.ai."');
    expect(webSearchFallbackSearxngAfterRestartPromptSuffix(false)).toContain('can restart lynox to use SearXNG');
    expect(webSearchFallbackSearxngAfterRestartPromptSuffix(false)).not.toContain('support@lynox.ai');
  });
});

describe('the suffix when the network settings block every search', () => {
  it.each([
    [false, ' Only the owner of this instance can change them.'],
    [true, ' lynox sets them for this hosted instance. The owner of this instance can ask lynox support about them at support@lynox.ai.'],
  ] as const)('names the cause as its own rule, and who can change it (hosted: %s)', (provisioned, who) => {
    const text = policyBlocksSearchPromptSuffix(provisioned);
    expect(text).toContain('## Web search is blocked by the network settings of this instance');
    expect(text).toContain(`- **Name the cause.** Whenever you cannot look something up on the web, say so with this reason, in the user's language:\n  > "Web search is blocked by the network settings of this instance.${who}"\n  Then offer to answer from what you already know, and say that this may be out of date.`);
    expect(text).toContain('- Do not suggest SearXNG, `docker compose` or `SEARXNG_URL`: they do not change this setting.');
    // Only the "do not suggest" rule names them: no way out through SearXNG.
    expect(text.split('docker compose').length - 1).toBe(1);
    expect(text).not.toMatch(/—|–/);
  });
});

describe('the blocked suffix when the settings allow a provider a restart would register', () => {
  it.each([
    [false, ' They allow another search provider, which this instance can use after a restart. Only the owner of this instance can change the settings or restart it.'],
    [true, ' They allow another search provider, which this instance can use after a restart. Only lynox can change these settings or restart this hosted instance. The owner of this instance can ask lynox support at support@lynox.ai.'],
  ] as const)('names the provider it started with and the restart (hosted: %s)', (provisioned, who) => {
    const text = policyBlocksSearchPromptSuffix(provisioned, true);
    expect(text).toContain('do not allow the search provider this instance started with, so every search ends with "Blocked: …". They allow another one, which this instance can use only after a restart.');
    expect(text).not.toContain('allow no search provider');
    expect(text).toContain(`> "Web search is blocked by the network settings of this instance.${who}"`);
    expect(text.split('docker compose').length - 1).toBe(1);
    expect(text).not.toMatch(/—|–/);
  });

  it('leaves the restart out where none helps', () => {
    expect(policyBlocksSearchPromptSuffix(false, false)).toBe(policyBlocksSearchPromptSuffix(false));
    expect(policyBlocksSearchPromptSuffix(true)).not.toContain('restart');
  });
});

describe('the fallback suffix when the boot refused SearXNG by a rule', () => {
  it.each([
    ['policy-https', 'they allow only https, and the SearXNG address uses http'],
    ['policy-allowlist', 'the SearXNG host is not on the network allow-list'],
    ['policy', 'they do not allow the SearXNG address'],
  ] as const)('%s names the rule, not SearXNG setup', (code, rule) => {
    for (const provisioned of [false, true]) {
      const text = webSearchFallbackSearxngRefusedPromptSuffix(code, provisioned);
      expect(text).toContain(`- SearXNG is set up for this instance, but its network settings do not allow it: ${rule}, so searches run on the fallback. If the user asks why results are few or how search could be better, tell them this, and `);
      expect(text).toContain(' Do not suggest `docker compose` or `SEARXNG_URL`.\n');
      // The old way out is gone: SEARXNG_URL and docker are named only in the "do not suggest" rule.
      expect(text).not.toContain('docker compose up');
      expect(text.split('SEARXNG_URL').length - 1).toBe(1);
      // The rest of the fallback suffix stays.
      expect(text).toContain('## Web search is running on a fallback provider (best-effort)');
      expect(text).toContain('**try one reformulation**');
    }
  });

  it('points a hosted owner at support, a self-hosted one at the setting', () => {
    expect(webSearchFallbackSearxngRefusedPromptSuffix('policy-allowlist', false)).toContain('tell them this, and that the owner of this instance can allow SearXNG in the network settings; the integrations page shows where that setting is. Do not suggest');
    const hosted = webSearchFallbackSearxngRefusedPromptSuffix('policy-allowlist', true);
    expect(hosted).toContain('tell them this, and add: "lynox sets the network settings for this hosted instance. The owner of this instance can ask lynox support about them at support@lynox.ai." Do not suggest');
    expect(hosted).not.toContain('integrations page');
  });

  it('keeps the plain suffixes, with a fallback head that holds in every fallback case', () => {
    expect(WEB_SEARCH_FALLBACK_PROMPT_SUFFIX).toContain('suggest enabling SearXNG (`docker compose up`, or set `SEARXNG_URL`)');
    // The head holds in every fallback case, also where SearXNG is set up but not in use yet.
    expect(WEB_SEARCH_FALLBACK_PROMPT_SUFFIX).toContain('HTML-scrape fallback** — SearXNG is not in use.');
    expect(NO_WEB_SEARCH_PROMPT_SUFFIX).toContain('## Web search is NOT configured on this instance');
  });
});
