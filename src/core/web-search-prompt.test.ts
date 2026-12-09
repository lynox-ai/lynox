import { describe, it, expect } from 'vitest';
import { webSearchPromptCase } from './web-search-prompt.js';
import { applyEnforceHttps, applyNetworkPolicy, createToolContext } from './tool-context.js';
import type { ToolContext } from './tool-context.js';
import { DuckDuckGoProvider, SearXNGProvider } from '../integrations/search/search-provider.js';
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
  const https = ctx((c) => applyEnforceHttps(c, true));
  const guarded = ctx((c) => applyNetworkPolicy(c, 'guarded', []));

  it.each([
    ['SearXNG used', 'configured', null, denyAll, null],
    ['no web_research', 'none', null, allowAll, { kind: 'none' }],
    ['fallback, nothing refused', 'fallback', null, allowAll, { kind: 'fallback' }],
    ['fallback refused by deny-all, with no SearXNG', 'fallback', null, denyAll, { kind: 'policy-blocks-search' }],
    ['fallback refused by deny-all, SearXNG refused too', 'fallback', boot('policy-deny'), denyAll, { kind: 'policy-blocks-search' }],
    ['fallback not on the allow-list', 'fallback', boot('policy-allowlist'), listWithout, { kind: 'policy-blocks-search' }],
    ['SearXNG not on the allow-list, fallback is', 'fallback', boot('policy-allowlist'), listWith, { kind: 'fallback-searxng-refused', rule: 'policy-allowlist' }],
    ['SearXNG over http under enforce_https, fallback is https', 'fallback', { url: 'http://searxng.example.com', code: 'policy-https' }, https, { kind: 'fallback-searxng-refused', rule: 'policy-https' }],
    ['SearXNG refused for its URL, not by policy', 'fallback', boot('private-ip'), allowAll, { kind: 'fallback' }],
    ['fallback under guarded (search is discovery, open)', 'fallback', null, guarded, { kind: 'fallback' }],
  ] as const)('%s', (_name, status, refusal, c, expected) => {
    expect(webSearchPromptCase(status, refusal, c, null)).toEqual(expected);
  });

  it('follows a policy changed on the context after boot', () => {
    const c = ctx(() => {});
    expect(webSearchPromptCase('fallback', null, c, null)).toEqual({ kind: 'fallback' });
    applyNetworkPolicy(c, 'deny-all', []);
    expect(webSearchPromptCase('fallback', null, c, null)).toEqual({ kind: 'policy-blocks-search' });
  });

  it('checks a SearXNG in use against the policy of the moment: refused, no search goes out', () => {
    const c = ctx(() => {});
    const searxng = new SearXNGProvider(SEARXNG);
    expect(webSearchPromptCase('configured', null, c, searxng)).toBeNull();
    applyNetworkPolicy(c, 'deny-all', []);
    expect(webSearchPromptCase('configured', null, c, searxng)).toEqual({ kind: 'policy-blocks-search' });
    applyNetworkPolicy(c, 'allow-list', ['searxng.example.com']);
    expect(webSearchPromptCase('configured', null, c, searxng)).toBeNull();
    applyNetworkPolicy(c, 'allow-list', ['html.duckduckgo.com']);
    expect(webSearchPromptCase('configured', null, c, searxng)).toEqual({ kind: 'policy-blocks-search' });
    // A provider that is not SearXNG is not read as one.
    expect(webSearchPromptCase('configured', null, c, new DuckDuckGoProvider())).toBeNull();
  });

  it('says a SearXNG the boot refused is allowed now, once the rule no longer holds', () => {
    const c = ctx((x) => applyNetworkPolicy(x, 'allow-list', ['html.duckduckgo.com']));
    expect(webSearchPromptCase('fallback', boot('policy-allowlist'), c, null)).toEqual({ kind: 'fallback-searxng-refused', rule: 'policy-allowlist' });
    applyNetworkPolicy(c, 'allow-list', ['html.duckduckgo.com', 'searxng.example.com']);
    expect(webSearchPromptCase('fallback', boot('policy-allowlist'), c, null)).toEqual({ kind: 'fallback-searxng-after-restart' });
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
    expect(webSearchFallbackSearxngAfterRestartPromptSuffix(true)).toContain('support@lynox.ai');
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

  it('leaves the plain suffixes as they were', () => {
    expect(WEB_SEARCH_FALLBACK_PROMPT_SUFFIX).toContain('suggest enabling SearXNG (`docker compose up`, or set `SEARXNG_URL`)');
    expect(NO_WEB_SEARCH_PROMPT_SUFFIX).toContain('## Web search is NOT configured on this instance');
  });
});
