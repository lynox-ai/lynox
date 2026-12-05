/**
 * The form of every credential Anthropic issues — API keys, OAuth tokens and admin keys all
 * start with this prefix. One source for the secret store's masking pattern and for the check
 * that keeps a value of another form from being sent to api.anthropic.com. No runtime imports,
 * so a test that mocks the provider-key module still gets the real check.
 */
import type { LLMProvider } from '../../types/models.js';
export const ANTHROPIC_KEY_PREFIX = 'sk-ant-';
export const ANTHROPIC_KEY_BODY = '[A-Za-z0-9_-]{20,}';

const WHOLE_VALUE = new RegExp(`^${ANTHROPIC_KEY_PREFIX}${ANTHROPIC_KEY_BODY}$`);

/** Does the whole value (surrounding whitespace ignored) have the form of an Anthropic credential? */
export function hasAnthropicKeyShape(value: string): boolean {
  return WHOLE_VALUE.test(value.trim());
}

/**
 * Does a request on the Anthropic wire with this base URL go to api.anthropic.com?
 * Without a base URL the SDK falls back to `ANTHROPIC_BASE_URL`, and without that to
 * api.anthropic.com. A URL that does not parse counts as Anthropic: the only effect of
 * that answer is that a key is withheld, never that one is sent.
 */
export function anthropicWireTargetsAnthropicApi(apiBaseURL: string | undefined | null): boolean {
  const url = apiBaseURL !== undefined && apiBaseURL !== null && apiBaseURL !== ''
    ? apiBaseURL
    : process.env['ANTHROPIC_BASE_URL'];
  if (url === undefined || url === '') return true;
  try {
    // A trailing dot names the same host in DNS (`api.anthropic.com.`).
    return new URL(url).hostname.toLowerCase().replace(/\.$/, '') === 'api.anthropic.com';
  } catch {
    return true;
  }
}

/**
 * Is the config's legacy `api_key` an Anthropic key, given the instance's BASE provider?
 *
 * Only Anthropic historically kept its key in config.json, and the field has no schema
 * saying whose key it is. On an `openai` base it is the key of that endpoint's vendor
 * (Mistral, Groq, a local runtime), on a `custom` base the proxy's own key, and on
 * `vertex` nothing Anthropic issued. So it counts as the Anthropic key only on an
 * `anthropic` base or the legacy default (no provider).
 *
 * One rule for every place that would treat `api_key` as the Anthropic key: the
 * resolver's legacy fallback, the boot move of config secrets into the vault, and the
 * secret store's load from config. Three copies of it are how they drifted apart.
 */
export function configApiKeyIsAnthropicKey(baseProvider: LLMProvider | undefined | null): boolean {
  return baseProvider === undefined || baseProvider === null || baseProvider === 'anthropic';
}

/**
 * Does a value stored under the Anthropic name fit the destination `apiBaseURL`? A value of
 * another form never goes to api.anthropic.com; toward any other destination (a proxy the user
 * configured) the form does not count.
 */
export function anthropicKeyFitsDestination(value: string, apiBaseURL: string | undefined | null): boolean {
  return !anthropicWireTargetsAnthropicApi(apiBaseURL) || hasAnthropicKeyShape(value);
}

let engineEnvCopy: string | undefined;

/**
 * The engine copies the Anthropic key it resolved into `process.env.ANTHROPIC_API_KEY` for SDK
 * instances built without a base URL of ours. Recorded, so the copy is not mistaken later for a
 * key the user set in the environment (which is theirs and is not checked).
 */
export function recordEngineAnthropicEnvCopy(value: string): void {
  engineEnvCopy = value;
}

/** Is `value` the copy the engine itself put into the environment? */
export function isEngineAnthropicEnvCopy(value: string | undefined): boolean {
  return engineEnvCopy !== undefined && value === engineEnvCopy;
}

/** Forgets the recorded copy; for tests. */
export function resetEngineAnthropicEnvCopyForTests(): void {
  engineEnvCopy = undefined;
}

/**
 * Takes a stored value of another form out of a loaded config's legacy `api_key`, in memory
 * only. The raw readers of that field (workflow steps, spawned agents, pipelines) pair it with
 * the endpoint directly, so on an Anthropic base it must not hold a value that is not sent to
 * api.anthropic.com. config.json keeps the value: every writer of that file reads the file, not
 * a loaded config. A key the user set in the environment is theirs and stays. Says whether it
 * took the value out.
 */
export function dropStoredAnthropicKeyOfAnotherForm(config: {
  provider?: LLMProvider | undefined;
  api_key?: string | undefined;
  api_base_url?: string | undefined;
}): boolean {
  const key = config.api_key;
  if (key === undefined || key === '' || !configApiKeyIsAnthropicKey(config.provider)) return false;
  const envKey = process.env['ANTHROPIC_API_KEY'];
  if (envKey !== undefined && envKey !== '' && envKey === key && !isEngineAnthropicEnvCopy(envKey)) return false;
  if (anthropicKeyFitsDestination(key, config.api_base_url)) return false;
  delete config.api_key;
  return true;
}
