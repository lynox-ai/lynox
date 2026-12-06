import { describe, it, expect, vi } from 'vitest';
import type { ToolEntry, SecretStoreLike } from '../types/index.js';

/**
 * A note names a URL by scheme, host and path (`urlForNote`). Inside a tool call the URL may
 * carry stored values filled in, and the parser gives a value with a space, a quote or a
 * non-ASCII character back percent-encoded, a form the mask on the call's result does not know.
 * Inside a call the note therefore leaves out the part that holds a stored value in any form.
 * Placeholders only; only the LLM is mocked.
 */

vi.mock('@anthropic-ai/sdk', () => {
  class MockAnthropic { beta = { messages: { stream: vi.fn() } }; }
  class APIError extends Error {}
  return { default: MockAnthropic, APIError };
});
vi.mock('./stream.js', () => ({ StreamProcessor: vi.fn() }));

import { Agent } from './agent.js';
import { runInCallSlot } from './call-connection.js';
import { urlForNote } from './write-notes.js';
import { RedirectRefusedAfterWrite } from '../tools/builtin/http.js';

const VALUE = 'place holder"value-0000-wxyz';
const ENCODED = 'place%20holder%22value-0000-wxyz';
const MASKED = '***wxyz';
const PATH_HIDDEN = '/(path not shown: it holds a stored secret)';
const mask = (t: string): string => t.split(VALUE).join(MASKED);
const inCall = <T>(fn: () => T): T => runInCallSlot({ mask }, fn);

describe('a note names a URL without a stored value the parser rewrote', () => {
  it('inside a call, leaves out a path that holds a stored value in its encoded form', () => {
    const note = inCall(() => urlForNote(`https://api.example.com/v1/${VALUE}/items`));
    expect(note).toBe(`https://api.example.com${PATH_HIDDEN}`);
    expect(note).not.toContain(ENCODED);
    expect(note).not.toContain('holder');
  });

  it('inside a call, masks a stored value the parser kept as it is', () => {
    const plain = 'placeholdervalue00000wxyz';
    const own = (t: string): string => t.split(plain).join(MASKED);
    const note = runInCallSlot({ mask: own }, () => urlForNote(`https://api.example.com/v1/${plain}/items`));
    expect(note).toBe(`https://api.example.com/v1/${MASKED}/items`);
  });

  it('the message of a write redirected after it was sent leaves out both URLs that hold a stored value', () => {
    const err = inCall(() => new RedirectRefusedAfterWrite(
      { method: 'POST', url: `https://api.example.com/v1/${VALUE}` },
      `https://other.example.net/next/${VALUE}`,
      'another',
      undefined,
    ));
    expect(err.message).not.toContain(ENCODED);
    expect(err.message).not.toContain('holder');
    expect(err.message).toContain(`POST https://api.example.com${PATH_HIDDEN}`);
    expect(err.message).toContain(`https://other.example.net${PATH_HIDDEN}`);
  });

  it('CONTROL: inside a call, a URL without a stored value is named as parsed', () => {
    expect(inCall(() => urlForNote('https://api.example.com/v1/a b?q=1'))).toBe('https://api.example.com/v1/a%20b');
  });

  it('CONTROL: outside a call, the note is the parsed URL as before', () => {
    expect(urlForNote(`https://api.example.com/v1/${VALUE}`)).toBe(`https://api.example.com/v1/${ENCODED}`);
  });
});

describe('a tool call carries the mask its result passes', () => {
  /** A vault with one consented name, TOKEN, whose value is {@link VALUE}; it masks that value. */
  function vault(): SecretStoreLike {
    return {
      getMasked: () => MASKED, resolve: () => VALUE, listNames: () => ['TOKEN'], containsSecret: () => false,
      maskSecrets: mask, recordConsent: () => {}, hasConsent: () => true, isExpired: () => false,
      findUnresolvedSecretRefs: () => [],
      extractSecretNames: (input: unknown) => (JSON.stringify(input).includes('secret:TOKEN') ? ['TOKEN'] : []),
      resolveSecretRefs: (input: unknown) => JSON.parse(JSON.stringify(input).split('secret:TOKEN').join(VALUE.replaceAll('"', '\\"'))) as unknown,
    } as unknown as SecretStoreLike;
  }

  it('a handler that names its URL in a note shows no stored value in any form', async () => {
    const tool = {
      definition: { name: 'note_url', description: 'note_url', input_schema: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] } },
      handler: async (input: unknown) => `named ${urlForNote((input as { url: string }).url)}`,
    } as unknown as ToolEntry;
    const agent = new Agent({ name: 'a', model: 'claude-sonnet-4-6', provider: 'anthropic', tools: [tool], secretStore: vault() });
    type Exec = { _executeOneInner(tc: unknown): Promise<{ content: unknown; is_error?: boolean }> };
    const result = await (agent as unknown as Exec)._executeOneInner({ type: 'tool_use', id: 't1', name: 'note_url', input: { url: 'https://api.example.com/v1/secret:TOKEN' } });
    const text = String(result.content);
    expect(text).toContain(`named https://api.example.com${PATH_HIDDEN}`);
    expect(text).not.toContain(ENCODED);
    expect(text).not.toContain('holder');
  });
});
