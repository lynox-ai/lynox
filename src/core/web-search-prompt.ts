import type { ToolContext } from './tool-context.js';
import type { LynoxUserConfig } from '../types/index.js';
import { BraveSearchProvider, FallbackSearchProvider, SearXNGProvider, bravePolicyRefusal, duckDuckGoPolicyRefusal, policyRefusalCode, searxngPolicyRefusal, searxngUrlProblem } from '../integrations/search/search-provider.js';
import type { SearchProvider } from '../integrations/search/search-provider.js';
import {
  NO_WEB_SEARCH_PROMPT_SUFFIX,
  WEB_SEARCH_FALLBACK_PROMPT_SUFFIX,
  policyBlocksSearchPromptSuffix,
  webSearchFallbackSearxngAfterRestartPromptSuffix,
  webSearchFallbackSearxngRefusedPromptSuffix,
} from './prompts.js';

/**
 * Which web-search suffix a session's prompt gets:
 * - `policy-blocks-search`: the registered provider (SearXNG or the fallback) is refused by this
 *   instance's network settings for every search, so no search goes out; the way out is the network
 *   settings, not SearXNG. `restartHelps`: the settings allow a provider a restart would register
 *   (the SearXNG a restart would use, or the fallback), which lynox picks up only when it restarts.
 * - `fallback-searxng-refused`: the boot refused SearXNG by an egress rule, a rule refuses the URL a
 *   restart would use, and the fallback searches; `rule` is that rule's code (`policy-https`,
 *   `policy-allowlist`, `policy`).
 * - `fallback-searxng-after-restart`: the boot refused the SearXNG URL by an egress rule, the
 *   settings allow it now, and the fallback searches until the instance restarts.
 * - `fallback`: the fallback searches, no SearXNG refused by policy.
 * - `none`: no `web_research` at all.
 * - null: SearXNG or Brave is used and allowed; no suffix. With Brave, its secondary (SearXNG or
 *   the fallback) is read the same way when the settings refuse Brave.
 * Both providers are judged against the context as it is when the session builds its prompt, so a
 * policy changed at runtime is followed. Which provider is registered is the boot's decision, and
 * only a restart changes it. `searxngUrl` is the SearXNG URL a restart would use, null when none.
 */
export type WebSearchPromptCase =
  | { kind: 'policy-blocks-search'; restartHelps: boolean }
  | { kind: 'fallback-searxng-refused'; rule: string }
  | { kind: 'fallback-searxng-after-restart' }
  | { kind: 'fallback' }
  | { kind: 'none' };

export function webSearchPromptCase(
  status: 'configured' | 'fallback' | 'none',
  bootRefusal: { readonly url: string; readonly code: string } | null,
  ctx: ToolContext | undefined,
  provider: SearchProvider | null,
  searxngUrl: string | null,
): WebSearchPromptCase | null {
  const ddgRefused = duckDuckGoPolicyRefusal(ctx) !== undefined;
  // The SearXNG a restart would use, and whether the settings allow it now. A URL the boot would
  // refuse for itself (not by policy) is not used, and is not read against the policy either.
  const restartUrl = searxngUrl !== null && searxngUrlProblem(searxngUrl) === undefined ? searxngUrl : null;
  const restartRefusal = restartUrl === null ? undefined : searxngPolicyRefusal(restartUrl, ctx);
  const restartSearxngAllowed = restartUrl !== null && restartRefusal === undefined;
  if (status === 'configured') {
    // Brave first, then its secondary: whichever the settings allow now answers the search.
    // While Brave's last call failed (a rejected key or parameter), the secondary answers.
    if (provider instanceof FallbackSearchProvider && provider.primary instanceof BraveSearchProvider) {
      const braveRefused = bravePolicyRefusal(ctx) !== undefined;
      if (!braveRefused && !provider.primaryFailing) return null;
      const secondary = provider.secondary;
      if (secondary instanceof SearXNGProvider && searxngPolicyRefusal(secondary.baseUrl, ctx) === undefined) return null;
      if (secondary !== null && !(secondary instanceof SearXNGProvider) && !ddgRefused) return { kind: 'fallback' };
      // Brave allowed but failing, nothing behind it: the tool reports the failure itself.
      if (!braveRefused) return null;
      // A restart re-runs the boot: a SearXNG refused now is left out and the fallback put behind
      // Brave, and a SearXNG the settings allow now is added where the fallback stood.
      return {
        kind: 'policy-blocks-search',
        restartHelps: (secondary instanceof SearXNGProvider && !ddgRefused) || (restartSearxngAllowed && !(secondary instanceof SearXNGProvider)),
      };
    }
    // Only SearXNG is registered: a policy that refuses it now leaves no search until a restart
    // registers a provider the settings allow, the SearXNG a restart would use or the fallback.
    if (!(provider instanceof SearXNGProvider) || searxngPolicyRefusal(provider.baseUrl, ctx) === undefined) return null;
    return { kind: 'policy-blocks-search', restartHelps: !ddgRefused || restartSearxngAllowed };
  }
  if (status === 'none') return { kind: 'none' };
  if (ddgRefused) return { kind: 'policy-blocks-search', restartHelps: restartSearxngAllowed };
  // The fallback searches. Its text names SearXNG only where the boot refused it by policy: only
  // then is it known that the policy, not an unreachable SearXNG, kept it out.
  if (bootRefusal === null || !bootRefusal.code.startsWith('policy') || restartUrl === null) return { kind: 'fallback' };
  if (restartRefusal === undefined) return { kind: 'fallback-searxng-after-restart' };
  return { kind: 'fallback-searxng-refused', rule: policyRefusalCode(restartRefusal) };
}

/** The suffix for a case; every kind has one, so a new kind cannot go without. */
export function webSearchPromptSuffix(searchCase: WebSearchPromptCase | null, provisioned: boolean): string {
  if (searchCase === null) return '';
  switch (searchCase.kind) {
    case 'none': return NO_WEB_SEARCH_PROMPT_SUFFIX;
    case 'policy-blocks-search': return policyBlocksSearchPromptSuffix(provisioned, searchCase.restartHelps);
    case 'fallback-searxng-refused': return webSearchFallbackSearxngRefusedPromptSuffix(searchCase.rule, provisioned);
    case 'fallback-searxng-after-restart': return webSearchFallbackSearxngAfterRestartPromptSuffix(provisioned);
    case 'fallback': return WEB_SEARCH_FALLBACK_PROMPT_SUFFIX;
    default: {
      const unhandled: never = searchCase;
      return unhandled;
    }
  }
}

/** What the engine knows about web search, as the session reads it. */
export interface WebSearchState {
  getWebSearchStatus(): 'configured' | 'fallback' | 'none';
  getSearxngBootRefusal(): { readonly url: string; readonly code: string } | null;
  getToolContext(): ToolContext | undefined;
  getSearchProvider(): SearchProvider | null;
  getUserConfig(): LynoxUserConfig;
}

/** The web-search suffix of a session's prompt, from the engine's state and the policy of the moment. */
export function webSearchPromptSuffixFor(engine: WebSearchState, provisioned: boolean): string {
  // The URL a restart would use, in the engine's order (`_initIntegrations`): env, then config.
  // An empty env value is no URL, as for the engine.
  const searxngUrl = (process.env['SEARXNG_URL'] ?? engine.getUserConfig().searxng_url) || null;
  const searchCase = webSearchPromptCase(
    engine.getWebSearchStatus(), engine.getSearxngBootRefusal(), engine.getToolContext(), engine.getSearchProvider(), searxngUrl,
  );
  return webSearchPromptSuffix(searchCase, provisioned);
}
