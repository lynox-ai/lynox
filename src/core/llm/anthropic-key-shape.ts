/**
 * The form of every credential Anthropic issues — API keys, OAuth tokens and admin keys all
 * start with this prefix. One source for the secret store's masking pattern and for the check
 * that keeps a value of another form from being sent to api.anthropic.com.
 */
export const ANTHROPIC_KEY_PREFIX = 'sk-ant-';
export const ANTHROPIC_KEY_BODY = '[A-Za-z0-9_-]{20,}';

const WHOLE_VALUE = new RegExp(`^${ANTHROPIC_KEY_PREFIX}${ANTHROPIC_KEY_BODY}$`);

/** Does the whole value (surrounding whitespace ignored) have the form of an Anthropic credential? */
export function hasAnthropicKeyShape(value: string): boolean {
  return WHOLE_VALUE.test(value.trim());
}
