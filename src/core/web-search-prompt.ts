import type { ToolContext } from './tool-context.js';
import { SearXNGProvider, duckDuckGoPolicyRefusal, searxngPolicyRefusal } from '../integrations/search/search-provider.js';
import type { SearchProvider } from '../integrations/search/search-provider.js';

/**
 * Which web-search suffix a session's prompt gets:
 * - `policy-blocks-search`: the registered provider (SearXNG or the fallback) is refused by this
 *   instance's network settings for every search, so no search goes out; the way out is the network
 *   settings, not SearXNG.
 * - `fallback-searxng-refused`: the boot refused the SearXNG URL by an egress rule that still holds,
 *   and the fallback searches; `rule` is the boot's code (`policy-https`, `policy-allowlist`,
 *   `policy-deny`, `policy`).
 * - `fallback-searxng-after-restart`: the boot refused the SearXNG URL by an egress rule that no
 *   longer holds; the fallback searches until the instance restarts and picks SearXNG up.
 * - `fallback`: the fallback searches, no SearXNG refused by policy.
 * - `none`: no `web_research` at all.
 * - null: SearXNG is used and allowed; no suffix.
 * Both providers are judged against the context as it is when the session builds its prompt, so a
 * policy changed at runtime is followed. Which provider is registered is the boot's decision.
 */
export type WebSearchPromptCase =
  | { kind: 'policy-blocks-search' }
  | { kind: 'fallback-searxng-refused'; rule: string }
  | { kind: 'fallback-searxng-after-restart' }
  | { kind: 'fallback' }
  | { kind: 'none' };

export function webSearchPromptCase(
  status: 'configured' | 'fallback' | 'none',
  bootRefusal: { readonly url: string; readonly code: string } | null,
  ctx: ToolContext | undefined,
  provider: SearchProvider | null,
): WebSearchPromptCase | null {
  if (status === 'configured') {
    // Only SearXNG is registered: a policy that refuses it now leaves no search at all.
    return provider instanceof SearXNGProvider && searxngPolicyRefusal(provider.baseUrl, ctx) !== undefined ? { kind: 'policy-blocks-search' } : null;
  }
  if (status === 'none') return { kind: 'none' };
  if (duckDuckGoPolicyRefusal(ctx) !== undefined) return { kind: 'policy-blocks-search' };
  if (bootRefusal !== null && bootRefusal.code.startsWith('policy')) {
    return searxngPolicyRefusal(bootRefusal.url, ctx) === undefined
      ? { kind: 'fallback-searxng-after-restart' }
      : { kind: 'fallback-searxng-refused', rule: bootRefusal.code };
  }
  return { kind: 'fallback' };
}
