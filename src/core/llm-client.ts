/**
 * Centralized LLM client factory.
 *
 * Supports four providers:
 *   - anthropic (default): direct Anthropic API
 *   - vertex: Google Cloud Vertex AI (Claude via @anthropic-ai/vertex-sdk)
 *   - custom: LiteLLM or other Anthropic-compatible proxy
 *   - openai: OpenAI-compatible APIs (Mistral, Gemini, etc.)
 *
 * For vertex, call `initLLMProvider()` once at startup (async)
 * before calling `createLLMClient()` (sync).
 */
import Anthropic from '@anthropic-ai/sdk';
import type { LLMProvider, ProviderKey } from '../types/index.js';
import { getProviderDescriptor } from '../types/index.js';
import { OpenAIAdapter, fetchFollowingSameOrigin, type ApiKeyProvider } from './openai-adapter.js';
import { createVertexOAuthProvider } from './vertex-oauth.js';
import { withWireRules } from './llm-wire-rules.js';
import { providerListApplies, refusedProviderClass, refusingClient } from './contained-providers.js';
import { PROVIDER_SWITCH_HELD, providerSwitchHeld } from './exchange-provider-reset.js';
import { FixedTextError } from './error-egress.js';
import { countModelCalls, markModelCallsOnUse } from './model-call-count.js';
import { anthropicClientKeyRefused } from './llm/anthropic-key-shape.js';

// Cached dynamic module reference — loaded once via initLLMProvider()
type VertexCtor = new (opts: { projectId?: string | undefined; region?: string | undefined; accessToken?: string | undefined }) => Anthropic;

let _vertexCtor: VertexCtor | null = null;
let _activeProvider: LLMProvider = 'anthropic';

/**
 * Load the provider SDK module. Must be called before `createLLMClient()`
 * when using vertex. Safe to call multiple times.
 */
export async function initLLMProvider(provider: LLMProvider): Promise<void> {
  _activeProvider = provider;
  // 'anthropic', 'custom', and 'openai' need no dynamic import
  if (provider === 'vertex' && !_vertexCtor) {
    try {
      const mod = await import('@anthropic-ai/vertex-sdk');
      _vertexCtor = (mod.default ?? mod.AnthropicVertex) as unknown as VertexCtor;
    } catch {
      throw new Error(
        'Vertex provider requires @anthropic-ai/vertex-sdk. Install it with:\n' +
        '  pnpm add @anthropic-ai/vertex-sdk\n' +
        'Then configure GCP credentials (GOOGLE_APPLICATION_CREDENTIALS env var or gcloud auth).',
      );
    }
  }
}

export interface LLMClientOptions {
  provider?: LLMProvider | undefined;
  apiKey?: string | undefined;
  apiBaseURL?: string | undefined;
  /** GCP project ID for Vertex AI. */
  gcpProjectId?: string | undefined;
  /** GCP region for Vertex AI (e.g. 'europe-west4', 'us-east5'). */
  gcpRegion?: string | undefined;
  /** Model ID for OpenAI-compatible providers (e.g. 'mistral-large-2512'). */
  openaiModelId?: string | undefined;
  /** Auth mode for 'openai' provider. 'google-vertex' uses GOOGLE_APPLICATION_CREDENTIALS to generate OAuth tokens. Default: 'static'. */
  openaiAuth?: 'static' | 'google-vertex' | undefined;
}

/**
 * The fetch every Anthropic-wire client is built with: a redirect is followed only to the same
 * origin, as on the OpenAI-compatible wire, so the key and the conversation never go to a host
 * the base address did not name. A refused redirect answers with an error response in the
 * provider's own envelope, with a status the SDK does not retry, so it reports it in these
 * words instead of as a connection error it would retry. A followed hop whose request fails is thrown,
 * with the runtime's error as its cause: the SDK reads that as a connection error and retries.
 */
export const anthropicFetch = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  // The SDK passes the URL as a string; a Request would carry headers and a body this rule
  // does not see, so it is not taken.
  if (typeof input !== 'string' && !(input instanceof URL)) {
    return Promise.reject(new TypeError('the model client passes a URL, not a Request'));
  }
  return fetchFollowingSameOrigin(input.toString(), init ?? {}, (status, why, cause) => {
    if (status === null) throw new Error(`Anthropic API error: ${why}`, { cause });
    // A 304 cannot carry a body, so it is answered as a 400 that names it; the SDK retries
    // neither a 3xx nor a 400.
    const shown = status === 304 ? 400 : status;
    const message = status === 304 ? `${why} (the endpoint answered 304)` : why;
    return new Response(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message } }), {
      status: shown,
      headers: { 'content-type': 'application/json' },
    });
  });
};

/**
 * Create an Anthropic-compatible client for the configured provider.
 * Returns the base Anthropic type — Vertex SDK extends it.
 * For 'openai' provider, returns an OpenAIAdapter cast to Anthropic
 * (Agent only uses client.beta.messages.stream() which the adapter implements).
 */
export function createLLMClient(opts: LLMClientOptions = {}): Anthropic {
  const { client, counted } = buildLLMClient(opts);
  // The run cap counts a run's model requests (model-call-count.ts). Every client is built
  // here, so this is the one place that wraps them, last, over `withWireRules`.
  return counted ? countModelCalls(client) : markModelCallsOnUse(client);
}

/** `counted`: a Claude-wire client whose requests the run cap can count; the others mark. */
function buildLLMClient(opts: LLMClientOptions): { client: Anthropic; counted: boolean } {
  const provider = opts.provider ?? _activeProvider;
  // Dispatch on the registry descriptor's wire client instead of branching per
  // provider — so a new provider that reuses an existing wire protocol (e.g.
  // another OpenAI-compatible endpoint) needs no edit here. Byte-parity with the
  // previous per-provider branches: anthropic+custom → 'anthropic', vertex →
  // 'vertex', openai → 'openai'. An unregistered key falls back to the Anthropic
  // client, matching the old `else` branch.
  const wireClient = getProviderDescriptor(provider)?.wireClient ?? 'anthropic';
  // On an instance set up for a Shopify store, a client whose provider is not on the list
  // (`contained-providers.ts`) is built as one that sends nothing. Checked here, where every
  // model client is built; the Anthropic wire is checked below on the client itself, whose
  // base URL and key are the ones it will use (the SDK reads ANTHROPIC_BASE_URL itself).
  const listApplies = providerListApplies();
  // Held until the owner decides on the switch from Mistral to Anthropic (`providerSwitchHeld`,
  // exchange-provider-reset.ts): every client, on every wire, sends nothing. Here, where every
  // model client is built, so a chat, a scheduled run, a workflow and a helper call are all held.
  if (listApplies && providerSwitchHeld()) return { client: heldClient(opts), counted: false };

  if (wireClient === 'openai') {
    if (listApplies && refusedProviderClass({
      wire: 'openai', provider, baseURL: opts.apiBaseURL, apiKey: opts.apiKey,
      googleVertexAuth: opts.openaiAuth === 'google-vertex',
    }) !== null) return { client: refusingClient(), counted: false };
    // Anthropic also serves an OpenAI-compatible endpoint: a key of another form does not go
    // there either. Only for a named base: a client without one (at boot, before setup) has
    // no destination yet and is built as before.
    if (opts.openaiAuth !== 'google-vertex' && opts.apiBaseURL && anthropicClientKeyRefused(opts.apiBaseURL, opts.apiKey)) {
      return { client: refusingClient(STORED_KEY_NOT_ANTHROPIC), counted: false };
    }
    // `auth: google-vertex` sends a Google access token as the Bearer; it goes to a Google endpoint
    // only. Refused at the first request, not here, so a misconfigured instance still boots.
    if (opts.openaiAuth === 'google-vertex' && !isGoogleApiBase(opts.apiBaseURL)) {
      return { client: refusingClient(GOOGLE_VERTEX_AUTH_NOT_GOOGLE_BASE), counted: false };
    }
    // Boot-time tolerance: we DELIBERATELY do NOT throw here on missing
    // apiBaseURL / openaiModelId / apiKey. BYOK tenants legitimately reach
    // this codepath at boot with an empty vault — the customer is meant to
    // configure credentials via the SetupBanner UI, which they can only
    // reach if the engine successfully boots. Pre-2026-05-27: throws here
    // crash-looped meridian-demo and any future BYOK signup. The
    // OpenAIAdapter shape-validates at request-time and surfaces a 401
    // (or "missing baseURL") to the UI on first message, which is the
    // correct place to surface the error.
    const apiKey: ApiKeyProvider = opts.openaiAuth === 'google-vertex'
      ? createVertexOAuthProvider()
      : opts.apiKey ?? '';
    return {
      client: new OpenAIAdapter({
        baseURL: opts.apiBaseURL ?? '',
        apiKey,
        modelId: opts.openaiModelId ?? '',
      }) as unknown as Anthropic,
      counted: false,
    };
  }

  if (wireClient === 'vertex') {
    if (listApplies) return { client: refusingClient(), counted: false };
    if (!_vertexCtor) {
      throw new Error('Vertex provider not initialized. Call initLLMProvider("vertex") first.');
    }
    return {
      client: withWireRules(new _vertexCtor({
        projectId: opts.gcpProjectId,
        region: opts.gcpRegion,
      })),
      counted: true,
    };
  }

  // Standard Anthropic API. Every Claude-wire client goes through `withWireRules`, which
  // drops or rewrites the request fields a model rejects (llm-wire-rules.ts). The
  // OpenAI adapter does not: it translates every request itself, for models without
  // Anthropic wire rules.
  // Wrapping sends nothing, so the list is checked on the wrapped client, whose `baseURL`,
  // `apiKey` and `authToken` are the SDK's own after its env defaults.
  // Every request goes through lynox's own redirect rule (`anthropicFetch`), whichever base the
  // SDK settles on, the configured one or its env default.
  const client = opts.apiKey
    ? withWireRules(new Anthropic({ apiKey: opts.apiKey, baseURL: opts.apiBaseURL, fetch: anthropicFetch }))
    : opts.apiBaseURL
      ? withWireRules(new Anthropic({ baseURL: opts.apiBaseURL, fetch: anthropicFetch }))
      : withWireRules(new Anthropic({ fetch: anthropicFetch }));
  if (listApplies && refusedProviderClass({
    wire: 'anthropic', provider, baseURL: client.baseURL, apiKey: client.apiKey, authToken: client.authToken,
  }) !== null) return { client: refusingClient(), counted: false };
  // Every Anthropic client is built here, so this is the one place the key-form rule needs: a
  // key that is not an Anthropic key does not go to api.anthropic.com, from whichever source
  // (`anthropicClientKeyRefused`). Checked on the SDK's own values, after its env defaults.
  if (anthropicClientKeyRefused(client.baseURL, client.apiKey)) {
    return { client: refusingClient(STORED_KEY_NOT_ANTHROPIC), counted: false };
  }
  return { client, counted: true };
}

/**
 * A client built while the instance is held (`providerSwitchHeld`): every request asks again
 * whether the hold stands. While it does, the request throws the hold's text and sends nothing.
 * Once the owner has decided, the first request builds the client these options name, once, and
 * every later request goes to it. Options built from the Mistral pick are then refused by the
 * provider list like any other; a caller that keeps a client from boot (the inbox classifier) gets
 * one on the new provider through the engine's client switch (`engine.ts`), not through this.
 */
function heldClient(opts: LLMClientOptions): Anthropic {
  let built: Anthropic | undefined;
  const target = (): Anthropic => {
    if (providerSwitchHeld()) throw new FixedTextError(PROVIDER_SWITCH_HELD, PROVIDER_SWITCH_HELD);
    built ??= createLLMClient(opts);
    return built;
  };
  type Fn = (...args: unknown[]) => unknown;
  const on = (path: (c: Anthropic) => Record<string, unknown>, name: string) => (...args: unknown[]): unknown => {
    const holder = path(target());
    return (holder[name] as Fn).apply(holder, args);
  };
  const plain = (c: Anthropic): Record<string, unknown> => c.messages as unknown as Record<string, unknown>;
  const beta = (c: Anthropic): Record<string, unknown> => c.beta.messages as unknown as Record<string, unknown>;
  const plainBatches = (c: Anthropic): Record<string, unknown> => c.messages.batches as unknown as Record<string, unknown>;
  const betaBatches = (c: Anthropic): Record<string, unknown> => c.beta.messages.batches as unknown as Record<string, unknown>;
  const messages = {
    create: on(plain, 'create'), stream: on(plain, 'stream'), countTokens: on(plain, 'countTokens'),
    batches: { create: on(plainBatches, 'create') },
  };
  const betaMessages = {
    create: on(beta, 'create'), stream: on(beta, 'stream'), countTokens: on(beta, 'countTokens'),
    batches: { create: on(betaBatches, 'create') },
  };
  return { messages, beta: { messages: betaMessages } } as unknown as Anthropic;
}

/** What a request says when its key was refused for not being an Anthropic key. */
export const STORED_KEY_NOT_ANTHROPIC =
  'Nothing was sent: the key stored for Anthropic is not an Anthropic key. '
  + 'Save your Anthropic key in Settings → Configuration, or store this key under the provider it belongs to.';

/** What a request says when `auth: google-vertex` is set for an address that is not Google's. */
export const GOOGLE_VERTEX_AUTH_NOT_GOOGLE_BASE =
  'Nothing was sent: this provider is set to auth: google-vertex, which sends a Google access token, and its address is not a Google API address. '
  + 'Use a Vertex AI endpoint (https://…googleapis.com or https://…prediction.vertexai.goog) for it, '
  + 'or set its auth to static and give it an API key.';

/**
 * Whether `baseURL` names a Google API endpoint over https: the host is `googleapis.com` or a name
 * under it (Vertex AI serves `aiplatform.googleapis.com` and `<region>-aiplatform.googleapis.com`),
 * or a Vertex AI dedicated endpoint under `prediction.vertexai.goog` (`.goog` is Google's own
 * top-level domain). A missing or unparsable address, another scheme, or a host that only contains
 * one of these names is not.
 */
export function isGoogleApiBase(baseURL: string | undefined): boolean {
  if (!baseURL) return false;
  let url: URL;
  try { url = new URL(baseURL); } catch { return false; }
  if (url.protocol !== 'https:') return false;
  const host = url.hostname.toLowerCase();
  return host === 'googleapis.com' || host.endsWith('.googleapis.com') || host.endsWith('.prediction.vertexai.goog');
}

/** Get the currently active provider (set by initLLMProvider). */
export function getActiveProvider(): LLMProvider {
  return _activeProvider;
}

/** Whether the active provider is a custom (non-Anthropic) proxy or OpenAI-compatible. */
export function isCustomProvider(): boolean {
  return _activeProvider === 'custom' || _activeProvider === 'openai';
}

/**
 * The client to use for a resolved tier snapshot — the end-to-end half of hybrid
 * routing. In standard mode (and for a hybrid slot that neither changes the
 * provider nor supplies its own creds) the AMBIENT client is reused: byte-parity,
 * and it keeps the ambient client's configured key (a credless same-provider slot
 * must NOT silently fall back to a default env key). A hybrid slot that changes
 * the provider OR carries its own endpoint/key gets a dedicated client built for
 * it (mapping the registry provider to its wire client).
 */
export function clientForTierSnapshot(
  snap: { provider: ProviderKey; modelId: string; apiKey?: string | undefined; apiBaseURL?: string | undefined },
  ambient: Anthropic,
  ambientProvider: LLMProvider,
): Anthropic {
  const changesProvider = snap.provider !== ambientProvider;
  if (snap.apiBaseURL === undefined && snap.apiKey === undefined && !changesProvider) {
    return ambient;
  }
  const wire = getProviderDescriptor(snap.provider)?.wireClient ?? 'anthropic';
  const provider: LLMProvider = wire === 'openai' ? 'openai' : wire === 'vertex' ? 'vertex' : 'anthropic';
  return createLLMClient({
    provider,
    apiKey: snap.apiKey,
    apiBaseURL: snap.apiBaseURL,
    openaiModelId: snap.modelId,
  });
}
