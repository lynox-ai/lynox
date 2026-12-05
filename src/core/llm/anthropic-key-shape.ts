/**
 * The form of every credential Anthropic issues — API keys, OAuth tokens and admin keys all
 * start with this prefix. One source for the secret store's masking pattern and for the check
 * that keeps a value of another form from being sent to api.anthropic.com. No imports, so a
 * test that mocks the provider-key module still gets the real check.
 */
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
