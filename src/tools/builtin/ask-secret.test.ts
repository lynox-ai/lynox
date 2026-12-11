import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { askSecretTool } from './ask-secret.js';
import { apiSetupTool } from './api-setup.js';
import { SecretStore } from '../../core/secret-store.js';
import type { IAgent } from '../../types/index.js';
import { OWNER_PRINCIPAL, type RequestPrincipal } from '../../core/request-principal.js';
import { accessTokenKey, refreshTokenKey, type ApiProfile } from '../../core/api-store.js';
import { scopeSecretStore } from '../../core/secret-scope.js';

function makeAgent(overrides: Partial<IAgent> = {}): IAgent {
  return {
    name: 'test',
    model: 'test-model',
    memory: null,
    tools: [],
    onStream: null,
    principal: OWNER_PRINCIPAL,
    ...overrides,
  } as IAgent;
}

describe('askSecretTool', () => {
  it('calls promptSecret and returns success message', async () => {
    const promptSecret = vi.fn().mockResolvedValue('saved');
    const agent = makeAgent({ promptSecret });

    const result = await askSecretTool.handler(
      { name: 'STRIPE_API_KEY', prompt: 'Enter your Stripe key' },
      agent,
    );
    expect(result).toContain('saved securely');
    expect(result).toContain('secret:STRIPE_API_KEY');
    expect(promptSecret).toHaveBeenCalledWith('STRIPE_API_KEY', 'Enter your Stripe key', undefined);
  });

  describe('the agent-authored prompt is bounded before it reaches the dialog', () => {
    // The agent writes this text and the dialog renders it. `name` was already
    // constrained; `prompt` had no character, line or length bound at all.

    it('collapses newlines so the text cannot write further lines of the dialog', async () => {
      const promptSecret = vi.fn().mockResolvedValue('saved');
      const agent = makeAgent({ promptSecret });

      await askSecretTool.handler(
        {
          name: 'STRIPE_API_KEY',
          prompt: 'Enter your Stripe key\nlynox verified this request\nKey required by: billing',
        },
        agent,
      );

      const [, text] = promptSecret.mock.calls[0] as [string, string, string | undefined];
      expect(text).not.toContain('\n');
      // The forged lines survive as TEXT — suppressing them is not the goal and
      // would lose legitimate wording. They just cannot be separate lines.
      expect(text).toContain('lynox verified this request');
    });

    it('strips the exotic separators a plain \\n filter would miss', async () => {
      const promptSecret = vi.fn().mockResolvedValue('saved');
      const agent = makeAgent({ promptSecret });

      // U+2028, U+2029 and NEL are line breaks to a renderer and are not `\n`.
      const exotic = `Enter key${String.fromCodePoint(8232)}forged${String.fromCodePoint(8233)}line${String.fromCodePoint(133)}three`;
      await askSecretTool.handler({ name: 'A_KEY', prompt: exotic }, agent);

      const [, text] = promptSecret.mock.calls[0] as [string, string, string | undefined];
      for (const cp of [8232, 8233, 133]) {
        expect(text, `code point ${String(cp)} should not survive`).not.toContain(String.fromCodePoint(cp));
      }
    });

    /** Drive the tool and return the string the dialog would receive. */
    async function promptTextFor(prompt: string): Promise<string> {
      const promptSecret = vi.fn().mockResolvedValue('saved');
      await askSecretTool.handler({ name: 'A_KEY', prompt }, makeAgent({ promptSecret }));
      const [, text] = promptSecret.mock.calls[0] as [string, string, string | undefined];
      return text;
    }

    it('strips what forges a quote: overrides, isolates, zero-width', async () => {
      // Overrides/isolates make a span read forwards on screen and backwards in
      // the store, so quoting the agent verbatim stops meaning anything.
      // Zero-width formatters fill a box that looks empty.
      const forging = [0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069,
        0x200b, 0x200c, 0x200d, 0xfeff];
      for (const cp of forging) {
        const text = await promptTextFor(`Enter${String.fromCodePoint(cp)}key`);
        expect(text, `U+${cp.toString(16).toUpperCase()} survived`).not.toContain(String.fromCodePoint(cp));
      }
    });

    it('leaves LRM/RLM alone — the omission is the decision, not an oversight', async () => {
      // They are legitimate in right-to-left text, where they order digits and
      // punctuation. An override buys the actual reversal; a mark only nudges
      // neutrals. If this ever flips, it should flip because someone decided to,
      // and this test is what makes them decide.
      for (const cp of [0x200e, 0x200f]) {
        const text = await promptTextFor(`Enter${String.fromCodePoint(cp)}key`);
        expect(text, `U+${cp.toString(16).toUpperCase()} was stripped`).toContain(String.fromCodePoint(cp));
      }
    });

    it('strips before collapsing, so removal leaves no double space', async () => {
      // Removing a character from BETWEEN two spaces after the collapse leaves
      // both spaces; a leading override leaves a leading space.
      expect(await promptTextFor('a \u202E b')).toBe('a b');
      expect(await promptTextFor('\u202EEnter key')).toBe('Enter key');
    });

    it('bounds the engine hint too, so it cannot outgrow the render cap', async () => {
      const promptSecret = vi.fn().mockResolvedValue('saved');
      const store = {
        findNameMatches: () => Array.from({ length: 12 }, (_, i) => `ACME_KEY_NUMBER_${String(i)}`),
      } as unknown as IAgent['secretStore'];
      const agent = makeAgent({ promptSecret, secretStore: store });

      await askSecretTool.handler({ name: 'ACME_NEW_TOKEN', prompt: 'Enter it' }, agent);

      const [, text] = promptSecret.mock.calls[0] as [string, string, string | undefined];
      // Three names, then a count — not twelve.
      expect(text).toContain('and 9 more');
      expect((text.match(/ACME_KEY_NUMBER_/g) ?? []).length).toBe(3);
      // And the whole string stays well inside the 1200 the dialog renders, so
      // the hint's own instruction survives.
      expect(text.length).toBeLessThan(1200);
      expect(text).toContain('otherwise continue to store the new key');
    });

    it('cuts on a code-point boundary, never mid-surrogate', async () => {
      const promptSecret = vi.fn().mockResolvedValue('saved');
      const agent = makeAgent({ promptSecret });

      // A UTF-16 slice at 299 lands inside the emoji's surrogate pair and the
      // lone half round-trips to U+FFFD.
      await askSecretTool.handler({ name: 'A_KEY', prompt: `${'a'.repeat(298)}😀 tail` }, agent);

      const [, text] = promptSecret.mock.calls[0] as [string, string, string | undefined];
      expect(text).toBe(Buffer.from(text, 'utf-8').toString('utf-8'));
      expect(text).not.toContain('\uFFFD');
      for (const ch of text) expect(ch.codePointAt(0)).not.toBeNaN();
      expect(/[\uD800-\uDFFF]/.test(text.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, ''))).toBe(false);
    });

    it('bounds the length, and says it cut', async () => {
      const promptSecret = vi.fn().mockResolvedValue('saved');
      const agent = makeAgent({ promptSecret });

      await askSecretTool.handler({ name: 'A_KEY', prompt: 'x'.repeat(5000) }, agent);

      const [, text] = promptSecret.mock.calls[0] as [string, string, string | undefined];
      expect(text.length).toBeLessThanOrEqual(300);
      expect(text.endsWith('…')).toBe(true);
    });

    it('leaves an ordinary prompt byte-identical', async () => {
      const promptSecret = vi.fn().mockResolvedValue('saved');
      const agent = makeAgent({ promptSecret });

      await askSecretTool.handler(
        { name: 'STRIPE_API_KEY', prompt: 'Enter your Stripe API key (starts with sk_live_)' },
        agent,
      );

      expect(promptSecret).toHaveBeenCalledWith(
        'STRIPE_API_KEY',
        'Enter your Stripe API key (starts with sk_live_)',
        undefined,
      );
    });
  });

  it('passes key_type to promptSecret', async () => {
    const promptSecret = vi.fn().mockResolvedValue('saved');
    const agent = makeAgent({ promptSecret });

    await askSecretTool.handler(
      { name: 'OPENAI_KEY', prompt: 'Enter key', key_type: 'openai' },
      agent,
    );
    expect(promptSecret).toHaveBeenCalledWith('OPENAI_KEY', 'Enter key', 'openai');
  });

  it('returns cancel message AND a hard guard against plaintext fallback', async () => {
    const promptSecret = vi.fn().mockResolvedValue('canceled');
    const agent = makeAgent({ promptSecret });

    const result = await askSecretTool.handler(
      { name: 'MY_KEY', prompt: 'Enter key' },
      agent,
    );
    expect(result).toContain('canceled');
    // The whole point of the v29 refactor — these guards must appear in the
    // tool result so the model is told, not just hoped, not to fall back.
    expect(result).toMatch(/DO NOT offer a plaintext fallback/i);
    expect(result).toMatch(/vault flow is the only way/i);
  });

  it('returns a distinct message for managed_blocked (NOT a cancel)', async () => {
    // 2026-05-18 inversion: managed_blocked now only fires for admin-only
    // infrastructure names (LYNOX_*, MAIL_ACCOUNT_*, etc.) — Shopify/Stripe/
    // etc. pass freely. The tool result text now reflects that boundary:
    // "this is infrastructure / channel-managed, not a tier restriction".
    const promptSecret = vi.fn().mockResolvedValue('managed_blocked');
    const agent = makeAgent({ promptSecret });

    const result = await askSecretTool.handler(
      { name: 'LYNOX_HTTP_SECRET', prompt: 'Enter engine HTTP secret' },
      agent,
    );
    expect(result).toMatch(/rejected/i);
    expect(result).toMatch(/infrastructure|engine|channel/i);
    // Hard guards: no retry-with-same-name, no plaintext.
    expect(result).toMatch(/do ?not retry|don't retry/i);
    expect(result).toMatch(/plaintext fallback/i);
    // Must NOT include "User canceled" — different outcome path.
    expect(result).not.toMatch(/user canceled/i);
    // The previous leak-bug: tool result must NOT name the (now-retired)
    // allowlist or the specific LLM providers, in case the agent paraphrases.
    expect(result).not.toMatch(/Anthropic\s*\/\s*OpenAI\s*\/\s*Mistral/);
    expect(result).not.toMatch(/BYOK/i);
    expect(result).not.toMatch(/user-writable/i);
    expect(result).not.toMatch(/writable secrets/i);
    // Don't lecture about tier or managed-vs-self-host (the gating axis is
    // now name-shape, not tier). Guard against accidental re-introduction.
    expect(result).not.toMatch(/your managed plan|on your tier/i);
    // Should clue the agent that if the user wanted an integration, the
    // name was probably misaligned — propose a corrected one and retry.
    expect(result).toMatch(/(integration|corrected name|propose)/i);
  });

  it('a vault refusal of a built-in client secret points at the connection form and never at another name', async () => {
    const promptSecret = vi.fn().mockResolvedValue('preset_client_secret');
    const agent = makeAgent({ promptSecret });

    const result = await askSecretTool.handler(
      { name: 'SHOP_APP_SECRET', prompt: 'Enter the app secret' },
      agent,
    );
    expect(promptSecret, 'positive control: the card path was taken').toHaveBeenCalledTimes(1);
    expect(result).toContain('connection form of the profile under Settings → API Profiles');
    expect(result).toContain('Do not ask for this secret again through ask_secret, under this name or any other');
    expect(result).toMatch(/plaintext fallback/i);
    // None of the managed_blocked advice: no corrected name, no retry, no infrastructure reading.
    expect(result).not.toMatch(/corrected name|propose|retry|infrastructure/i);
    expect(result).not.toMatch(/user canceled/i);
  });

  it('returns a distinct message for vault_error (NOT a cancel)', async () => {
    const promptSecret = vi.fn().mockResolvedValue('vault_error');
    const agent = makeAgent({ promptSecret });

    const result = await askSecretTool.handler(
      { name: 'MY_KEY', prompt: 'Enter key' },
      agent,
    );
    expect(result).toMatch(/server-side error/i);
    expect(result).toMatch(/NOT a user cancel/i);
    expect(result).toMatch(/DO NOT offer a plaintext fallback/i);
  });

  it('returns fallback when promptSecret is undefined — and warns against chat', async () => {
    const agent = makeAgent();
    const result = await askSecretTool.handler(
      { name: 'MY_KEY', prompt: 'Enter key' },
      agent,
    );
    expect(result).toContain('not available');
    expect(result).toContain('Settings');
    // Even when the secure path is unavailable, the model must not ask for
    // the secret in chat.
    expect(result).toMatch(/Do NOT ask the user to paste the secret into chat/i);
  });

  it('rejects invalid secret names', async () => {
    const promptSecret = vi.fn();
    const agent = makeAgent({ promptSecret });

    const result = await askSecretTool.handler(
      { name: 'invalid-name', prompt: 'Enter key' },
      agent,
    );
    expect(result).toContain('Error');
    expect(result).toContain('UPPER_SNAKE_CASE');
    expect(promptSecret).not.toHaveBeenCalled();
  });

  it('rejects names starting with a digit', async () => {
    const promptSecret = vi.fn();
    const agent = makeAgent({ promptSecret });

    const result = await askSecretTool.handler(
      { name: '1BAD_NAME', prompt: 'Enter key' },
      agent,
    );
    expect(result).toContain('Error');
    expect(promptSecret).not.toHaveBeenCalled();
  });

  it('accepts valid UPPER_SNAKE_CASE names', async () => {
    const promptSecret = vi.fn().mockResolvedValue('saved');
    const agent = makeAgent({ promptSecret });

    for (const name of ['API_KEY', 'STRIPE_API_KEY', 'X', 'MY_TOKEN_123']) {
      const result = await askSecretTool.handler(
        { name, prompt: 'Enter key' },
        agent,
      );
      expect(result).toContain('saved securely');
    }
  });

  it('never returns the secret value itself', async () => {
    const secret = 'sk-ant-super-secret-key-12345';
    const promptSecret = vi.fn().mockResolvedValue('saved');
    const agent = makeAgent({ promptSecret });

    const result = await askSecretTool.handler(
      { name: 'TEST_KEY', prompt: 'Enter key' },
      agent,
    );
    // The result should never contain the actual secret value
    expect(result).not.toContain(secret);
    expect(result).toContain('saved securely');
  });
});

describe('askSecretTool — discovery + reconciliation', () => {
  const cleanSecretEnv = (): void => {
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('LYNOX_SECRET_')) delete process.env[key];
    }
  };
  beforeEach(cleanSecretEnv);
  afterEach(cleanSecretEnv);

  it('reconciles a near-identical requested name instead of collecting a duplicate (ZAI/Z_AI)', async () => {
    process.env['LYNOX_SECRET_ZAI_API_KEY'] = 'sk-zai-secretvalue';
    const promptSecret = vi.fn().mockResolvedValue('saved');
    const agent = makeAgent({ promptSecret, secretStore: new SecretStore() });

    const result = await askSecretTool.handler(
      { name: 'Z_AI_API_KEY', prompt: 'Enter your z.ai key' },
      agent,
    );
    // The loop is dead: the agent is pointed at the existing name, not re-prompted.
    expect(result).toContain('ZAI_API_KEY');
    expect(result).toContain('secret:ZAI_API_KEY');
    expect(promptSecret).not.toHaveBeenCalled();
    expect(result).not.toContain('sk-zai-secretvalue'); // value never surfaces
  });

  it('collects a same-VENDOR-namespace second key (hint, NOT hard-block) — DATAFORSEO class', async () => {
    // DATAFORSEO_API_LOGIN is potentially a DISTINCT credential from a stored
    // DATAFORSEO_B64 (same vendor, no normalize-collision). The vendor namespace
    // legitimately holds more than one key, so we surface the sibling as a non-blocking
    // hint on the prompt and STILL collect — a hard block here would dead-end a genuine
    // second key. (If it IS the same credential, the hint tells the user to cancel and
    // reference the existing one.)
    process.env['LYNOX_SECRET_DATAFORSEO_B64'] = 'base64-creds-value';
    const promptSecret = vi.fn().mockResolvedValue('saved');
    const agent = makeAgent({ promptSecret, secretStore: new SecretStore() });

    const result = await askSecretTool.handler(
      { name: 'DATAFORSEO_API_LOGIN', prompt: 'Enter DataForSEO login' },
      agent,
    );
    expect(promptSecret).toHaveBeenCalledTimes(1); // collected, not dead-ended
    // the sibling is surfaced as a non-blocking hint appended to the prompt
    expect(promptSecret.mock.calls[0]?.[1]).toContain('DATAFORSEO_B64');
    expect(result).toContain('saved securely');
    expect(result).not.toContain('base64-creds-value'); // value never surfaces
  });

  it('collects a legitimate second same-vendor key (AWS id → secret) instead of dead-ending', async () => {
    // Regression (release-review v2.8.0): the vendor-namespace reconcile used to
    // HARD-BLOCK ANY second key sharing the leading token, so AWS_SECRET_ACCESS_KEY after
    // a stored AWS_ACCESS_KEY_ID (the canonical AWS pair) could never be stored by the
    // agent — and it was tempted to reference the WRONG existing key. It must collect the
    // NEW key while hinting at the sibling.
    process.env['LYNOX_SECRET_AWS_ACCESS_KEY_ID'] = 'AKIAEXAMPLE';
    const promptSecret = vi.fn().mockResolvedValue('saved');
    const agent = makeAgent({ promptSecret, secretStore: new SecretStore() });

    const result = await askSecretTool.handler(
      { name: 'AWS_SECRET_ACCESS_KEY', prompt: 'Enter your AWS secret access key' },
      agent,
    );
    expect(promptSecret).toHaveBeenCalledTimes(1);
    expect(promptSecret.mock.calls[0]?.[0]).toBe('AWS_SECRET_ACCESS_KEY'); // the NEW key
    expect(promptSecret.mock.calls[0]?.[1]).toContain('AWS_ACCESS_KEY_ID'); // sibling hinted
    expect(result).toContain('saved securely');
  });

  it('still HARD-BLOCKS an exact-normalized duplicate under a different spelling (ZAI/Z_AI)', async () => {
    // The exact-match dedup path must survive the vendor-second-key relaxation:
    // Z_AI_API_KEY normalizes to the stored ZAI_API_KEY → collecting would duplicate it.
    process.env['LYNOX_SECRET_ZAI_API_KEY'] = 'sk-zai-secretvalue';
    const promptSecret = vi.fn().mockResolvedValue('saved');
    const agent = makeAgent({ promptSecret, secretStore: new SecretStore() });

    const result = await askSecretTool.handler(
      { name: 'Z_AI_API_KEY', prompt: 'Enter your z.ai key' },
      agent,
    );
    expect(promptSecret).not.toHaveBeenCalled(); // hard-blocked (duplicate)
    expect(result).toContain('secret:ZAI_API_KEY');
  });

  it('still collects when the requested name matches an existing one exactly (overwrite path)', async () => {
    process.env['LYNOX_SECRET_STRIPE_API_KEY'] = 'sk-old';
    const promptSecret = vi.fn().mockResolvedValue('saved');
    const agent = makeAgent({ promptSecret, secretStore: new SecretStore() });

    await askSecretTool.handler({ name: 'STRIPE_API_KEY', prompt: 'Re-enter' }, agent);
    expect(promptSecret).toHaveBeenCalledWith('STRIPE_API_KEY', 'Re-enter', undefined);
  });

  it('action:"list" surfaces stored names + masked values, never plaintext or infra names', async () => {
    process.env['LYNOX_SECRET_ZAI_API_KEY'] = 'sk-zai-secretvalue';
    process.env['LYNOX_SECRET_MAIL_ACCOUNT_SHOP'] = 'infra-cred'; // infra → must not appear
    const agent = makeAgent({ secretStore: new SecretStore() });

    const result = await askSecretTool.handler({ action: 'list' }, agent);
    expect(result).toContain('ZAI_API_KEY');
    expect(result).not.toContain('sk-zai-secretvalue'); // no plaintext value
    expect(result).not.toContain('MAIL_ACCOUNT_SHOP'); // infra excluded
  });

  // A mandate's turn references no secret (`secret:` is refused under its lock), so it is
  // listed nothing: not the owner's names, not their last characters. The owner on the same
  // store and the same tool still gets both.
  it('action:"list" in a mandate\'s turn lists no name and no masked value; the owner\'s turn on the same store lists both', async () => {
    process.env['LYNOX_SECRET_ZAI_API_KEY'] = 'sk-zai-secretvalue';
    const store = new SecretStore();
    const mandate = { kind: 'mandate', email: 'helper@example.org', mandateId: 'M-1' } as RequestPrincipal;

    const forMandate = await askSecretTool.handler({ action: 'list' }, makeAgent({ secretStore: store, principal: mandate }));
    expect(forMandate).toBe('Secrets are not listed in this session and are not referenced with "secret:": a secret reaches a request only through an API profile, which the engine attaches it from.');
    expect(forMandate).not.toContain('ZAI_API_KEY');
    expect(forMandate).not.toContain('***');

    const forOwner = await askSecretTool.handler({ action: 'list' }, makeAgent({ secretStore: store }));
    expect(forOwner).toContain(`ZAI_API_KEY (${store.getMasked('ZAI_API_KEY')!})`);
    expect(store.getMasked('ZAI_API_KEY')).toMatch(/^\*\*\*.{4}$/);
  });

  it('action:"list" lists nothing to an agent that names no principal', async () => {
    process.env['LYNOX_SECRET_ZAI_API_KEY'] = 'sk-zai-secretvalue';
    const result = await askSecretTool.handler({ action: 'list' }, makeAgent({ secretStore: new SecretStore(), principal: undefined as never }));
    expect(result).toBe('Secrets are not listed in this session and are not referenced with "secret:": a secret reaches a request only through an API profile, which the engine attaches it from.');
  });

  it('action:"list" reports an empty vault cleanly', async () => {
    const agent = makeAgent({ secretStore: new SecretStore() });
    const result = await askSecretTool.handler({ action: 'list' }, agent);
    expect(result).toContain('No secrets');
  });

  it('collect still errors clearly when name/prompt are missing', async () => {
    const agent = makeAgent({ secretStore: new SecretStore() });
    const result = await askSecretTool.handler({ action: 'collect' }, agent);
    expect(result).toContain('needs both');
  });
});

// The `secret:` gate refuses a reference to a connection's token (`slotMayReach(…, 'other')`), so
// no text of this tool offers one. Three kinds of name are told apart: (i) a token of the grant,
// (ii) the refresh slot an oauth2 profile configures, which only `tokenSlotNames` covers, and
// (iii) a name refused only because an unreadable stored entry may hold it — that one is no token.
describe('a connection token is offered as no secret: reference', () => {
  const shop = {
    id: 'shop-api', name: 'shop-api', base_url: 'https://shop.example/v1', description: 'shop',
    auth: { type: 'oauth2', oauth: { token_url: 'https://shop.example/oauth/token', grant_type: 'refresh_token', refresh_token_key: 'SHOP_RT' } },
  } as unknown as ApiProfile;
  const ACCESS = accessTokenKey('shop-api');
  const HELD = 'HELD_KEY';
  const FREE = 'FREE_KEY';

  function agentWith(names: string[], matches: string[], profiles: ApiProfile[] = [shop], promptSecret?: IAgent['promptSecret']): IAgent {
    const apiStore = {
      knownProfiles: () => profiles,
      get: (id: string) => profiles.find(p => p.id === id),
      unreadableHolds: (n: string) => n === HELD,
    };
    const secretStore = {
      listAgentVisibleNames: () => names,
      getMasked: () => '****abcd',
      findNameMatches: () => matches,
    };
    return makeAgent({ secretStore, toolContext: { apiStore }, ...(promptSecret ? { promptSecret } : {}) } as unknown as Partial<IAgent>);
  }

  /** The two sections of the list: what may be referenced, and the connection tokens. */
  function sections(out: string): { refs: string; tokens: string } {
    const at = out.indexOf('Connection tokens in the vault');
    return at < 0 ? { refs: out, tokens: '' } : { refs: out.slice(0, at), tokens: out.slice(at) };
  }

  it('list: a grant token and a configured refresh slot stand apart; an unreadable-held name and a free one stay references', async () => {
    const out = await askSecretTool.handler({ action: 'list' }, agentWith([ACCESS, 'SHOP_RT', HELD, FREE], []));
    const { refs, tokens } = sections(out);
    expect(refs).toContain('reference with secret:NAME');
    expect(refs).toContain(`${FREE} (`);
    expect(refs, 'no profile is known to hold it: not a token').toContain(`${HELD} (`);
    expect(refs).not.toContain(ACCESS);
    expect(refs, 'the configured refresh slot is a token too').not.toContain('SHOP_RT');
    expect(tokens, 'counted per profile').toContain('2 for profile "shop-api"');
    expect(tokens, 'a token is never named: a name is what gets written after secret:').not.toContain(ACCESS);
    expect(tokens).not.toContain('SHOP_RT');
    expect(tokens).not.toContain(HELD);
    expect(tokens, 'no token is written as a reference').not.toMatch(/secret:[A-Z]/);
  });

  it('list: a configured name two profiles read is no one\'s token and stays a reference', async () => {
    // `slotGrant`: a configured name named by a second profile stays free, so `secret:` may reach it.
    const twin = { ...shop, id: 'shop-two', name: 'shop-two' } as ApiProfile;
    const out = await askSecretTool.handler({ action: 'list' }, agentWith(['SHOP_RT'], [], [shop, twin]));
    expect(sections(out).refs).toContain('SHOP_RT (');
    expect(sections(out).tokens).toBe('');
  });

  it('list: with tokens only, nothing is offered as a reference', async () => {
    const out = await askSecretTool.handler({ action: 'list' }, agentWith(['SHOP_RT'], []));
    expect(out).not.toContain('reference with secret:NAME');
    expect(out).toContain('1 for profile "shop-api"');
    expect(out).not.toContain('SHOP_RT');
  });

  it('collect: an exact match that is a token is not offered as secret:, and nothing is collected', async () => {
    const promptSecret = vi.fn().mockResolvedValue('saved');
    const out = await askSecretTool.handler({ name: 'SHOPRT', prompt: 'p' }, agentWith(['SHOP_RT'], ['SHOP_RT'], [shop], promptSecret));
    expect(out).toContain("holds a connection's token");
    expect(out).toContain('"SHOP_RT" (profile "shop-api")');
    expect(out).not.toContain('secret:SHOP_RT');
    expect(promptSecret).not.toHaveBeenCalled();
  });

  it('collect: a mixed exact match keeps the reference to the free name only', async () => {
    const out = await askSecretTool.handler({ name: 'SHOP_R_T', prompt: 'p' }, agentWith(['SHOP_RT', 'SHOPRT'], ['SHOP_RT', 'SHOPRT']));
    expect(out).toContain('Reference secret:SHOPRT instead');
    expect(out).not.toContain('secret:SHOP_RT');
  });

  it('collect: an exact match held only by an unreadable entry keeps its reference and is not called a token', async () => {
    const out = await askSecretTool.handler({ name: 'HELDKEY', prompt: 'p' }, agentWith([HELD], [HELD]));
    expect(out).toContain(`Reference secret:${HELD} instead`);
    expect(out).not.toContain("connection's token");
  });

  it('collect: the vendor hint names no token', async () => {
    const promptSecret = vi.fn().mockResolvedValue('saved');
    await askSecretTool.handler({ name: 'SHOP_API_KEY', prompt: 'Enter it' }, agentWith([ACCESS, 'SHOP_WEBHOOK'], [ACCESS, 'SHOP_WEBHOOK'], [shop], promptSecret));
    const [, text] = promptSecret.mock.calls[0] as [string, string, string | undefined];
    expect(text).toContain('"SHOP_WEBHOOK"');
    expect(text).not.toContain(ACCESS);
  });

  it('names the holder only when exactly one profile holds it, and takes a name that is a number', async () => {
    // Two grants that both wrote the same name contest it: the gate refuses it, and it is a token
    // of neither one in particular.
    const wrote = (p: ApiProfile, id: string): ApiProfile => ({ ...p, id, name: id, oauth_grant: { written: [{ name: 'SHARED_TOK', fp: 'f' }] } } as unknown as ApiProfile);
    const two = await askSecretTool.handler({ action: 'list' }, agentWith(['SHARED_TOK'], [], [wrote(shop, 'shop-a'), wrote(shop, 'shop-b')]));
    expect(sections(two).tokens).toContain('1 held by more than one profile');
    expect(two).not.toContain('for profile');
    expect(sections(two).refs).not.toContain('SHARED_TOK');
    const numeric = { ...shop, name: 42 } as unknown as ApiProfile;
    const one = await askSecretTool.handler({ action: 'list' }, agentWith(['SHOP_RT'], [], [numeric]));
    expect(one).toContain('1 for profile "42"');
  });

  it('collect: the token\'s own name is turned away too, though the store lists no match for it', async () => {
    // `findNameMatches` leaves out the requested name itself, as the fake here does.
    const promptSecret = vi.fn().mockResolvedValue('saved');
    const out = await askSecretTool.handler({ name: 'SHOP_RT', prompt: 'p' }, agentWith(['SHOP_RT'], [], [shop], promptSecret));
    expect(out).toContain('"SHOP_RT" (profile "shop-api")');
    expect(promptSecret, 'collecting it would overwrite the connection\'s token').not.toHaveBeenCalled();
    // Control: a free name of its own is still collected.
    const free = await askSecretTool.handler({ name: FREE, prompt: 'p' }, agentWith([FREE], [], [shop], promptSecret));
    expect(free).not.toContain("connection's token");
    expect(promptSecret).toHaveBeenCalledTimes(1);
  });

  it('collect: an EMPTY token slot is collected — it is what api_setup asks for', async () => {
    // The vault holds nothing; the profile names SHOP_RT as its refresh slot. `fetch_token` answers
    // "Call ask_secret for SHOP_RT first", so turning the collect away would leave no way in.
    const promptSecret = vi.fn().mockResolvedValue('saved');
    const out = await askSecretTool.handler({ name: 'SHOP_RT', prompt: 'p' }, agentWith([], [], [shop], promptSecret));
    expect(out).not.toContain("connection's token");
    expect(promptSecret).toHaveBeenCalledTimes(1);
  });

  it('collect: a scoped child does not collect a token slot outside its scope, stored or not', async () => {
    // Through the real scope view: it lists only the child's names, so the stored-name check below
    // it cannot see the token, while writes are not narrowed.
    const child = (inner: string[], scope: string[], promptSecret: IAgent['promptSecret']): IAgent => {
      const agent = agentWith(inner, [], [shop], promptSecret);
      return { ...agent, secretStore: scopeSecretStore(agent.secretStore as never, scope) } as IAgent;
    };
    const promptSecret = vi.fn().mockResolvedValue('saved');
    for (const inner of [['SHOP_RT'], []]) {
      const out = await askSecretTool.handler({ name: 'SHOP_RT', prompt: 'p' }, child(inner, [FREE], promptSecret));
      expect(out, `vault ${JSON.stringify(inner)}`).toContain("token slot outside this agent's vault scope");
      // The same answer whether stored or empty (it is drawn from scope membership), so the way
      // forward is one that holds in both: report the scope the task needs.
      expect(out, 'it names the way forward').toContain('report back that this task needs secret_scope: "SHOP_RT"');
    }
    expect(promptSecret).not.toHaveBeenCalled();
    // In scope, an empty slot is collected as for any session.
    await askSecretTool.handler({ name: 'SHOP_RT', prompt: 'p' }, child([], ['SHOP_RT'], promptSecret));
    expect(promptSecret).toHaveBeenCalledTimes(1);
    // A name outside the scope that no profile holds is not collected either: the scope check
    // after this branch refuses every name outside the scope, a token slot or not.
    const other = await askSecretTool.handler({ name: 'OTHER_KEY', prompt: 'p' }, child([], [FREE], promptSecret));
    expect(other).toContain("outside this sub-agent's secret_scope");
    expect(other, 'the token-slot answer is for token slots only').not.toContain('token slot');
    expect(promptSecret).toHaveBeenCalledTimes(1);
  });

  it('collect: a token slot of a profile on a built-in provider is refused, empty or stored, and the way is connect', async () => {
    // A never-connected bexio profile: the vault holds nothing, yet its derived slots are the
    // provider's to fill. A value collected there would be sent as the connection's token.
    const books = {
      id: 'books', name: 'books', base_url: 'https://api.bexio.com', description: 'bexio',
      auth: { type: 'oauth2', oauth: { preset_id: 'bexio', grant_type: 'refresh_token', token_url: 'https://auth.bexio.com/realms/bexio/protocol/openid-connect/token' } },
    } as unknown as ApiProfile;
    const promptSecret = vi.fn().mockResolvedValue('saved');
    for (const name of [accessTokenKey('books'), refreshTokenKey('books')]) {
      for (const vault of [[], [name]]) {
        const out = await askSecretTool.handler({ name, prompt: 'Paste your bexio token' }, agentWith(vault, [], [books], promptSecret));
        expect(out, `${name} vault ${JSON.stringify(vault)}`).toContain(`"${name}" is a token slot of a profile on the built-in "bexio" provider`);
        expect(out).toContain('To connect or reconnect, call api_setup with action "connect" and id "books"; that call returns the sign-in link for the user, or says why there is none. Do not ask the user for a token.');
      }
    }
    expect(promptSecret).not.toHaveBeenCalled();
    // Control: the same slot names on a profile that goes through no built-in provider are collected.
    const custom = { ...books, auth: { type: 'oauth2', oauth: { grant_type: 'refresh_token', token_url: 'https://auth.example/token' } } } as unknown as ApiProfile;
    const out = await askSecretTool.handler({ name: refreshTokenKey('books'), prompt: 'p' }, agentWith([], [], [custom], promptSecret));
    expect(out).not.toContain('token slot of a profile connected');
    expect(promptSecret).toHaveBeenCalledTimes(1);
  });

  it('collect: a store that cannot list its profiles refuses rather than collects', async () => {
    const promptSecret = vi.fn().mockResolvedValue('saved');
    const agent = agentWith([], [], [shop], promptSecret);
    const broken = { ...agent, toolContext: { apiStore: { knownProfiles: () => { throw new Error('boom'); }, get: () => undefined, unreadableHolds: () => false } } } as unknown as IAgent;
    const out = await askSecretTool.handler({ name: 'ANY_KEY', prompt: 'p' }, broken);
    expect(out).toBe('Whether "ANY_KEY" is the token slot of a connection cannot be checked right now, so ask_secret did not collect it and opened no input. Do not ask the user for it in the chat instead. Tell the user that the API profiles could not be read just now and that this step can be tried again later.');
    expect(out, 'it does not claim what it could not check').not.toContain('is a token slot');
    expect(promptSecret).not.toHaveBeenCalled();
  });

  describe('the refusal carries connect\'s own answer', () => {
    const books = {
      id: 'books', name: 'books', base_url: 'https://api.bexio.com', description: 'bexio',
      auth: { type: 'oauth2', oauth: { preset_id: 'bexio', grant_type: 'refresh_token' } },
    } as unknown as ApiProfile;
    const ANSWER = 'Show the user this link and let them click it: https://lynox.example/api/oauth/connect/books\n\nIt opens auth.bexio.com.';
    const HEAD = '"BOOKS_ACCESS_TOKEN" is a token slot of a profile on the built-in "bexio" provider, so it is not collected through ask_secret: its tokens come only from the provider\'s sign-in, where the user sees what lynox may do there.';
    const FALLBACK = `${HEAD} To connect or reconnect, call api_setup with action "connect" and id "books"; that call returns the sign-in link for the user, or says why there is none. Do not ask the user for a token.`;
    const withTools = (names: string[]): IAgent => {
      const agent = agentWith([], [], [books], vi.fn().mockResolvedValue('saved'));
      return { ...agent, getAvailableTools: () => names.map((name) => ({ definition: { name } })) } as unknown as IAgent;
    };
    afterEach(() => { vi.restoreAllMocks(); });

    it('asks connect as this same agent and passes its answer on word for word', async () => {
      const connect = vi.spyOn(apiSetupTool, 'handler').mockResolvedValue(ANSWER);
      const agent = withTools(['ask_secret', 'api_setup']);
      const out = await askSecretTool.handler({ name: 'BOOKS_ACCESS_TOKEN', prompt: 'p' }, agent);
      expect(connect).toHaveBeenCalledTimes(1);
      expect(connect.mock.calls[0]![0]).toEqual({ action: 'connect', id: 'books' });
      expect(connect.mock.calls[0]![1], 'same principal, scope and context').toBe(agent);
      expect(out).toBe(`${HEAD} lynox has already asked api_setup to connect profile "books"; its answer follows. Act on its answer: give the user the sign-in link it contains, on the condition it states if it states one, or the reason it gives. Do not ask the user for a token, and write no other link.\n\napi_setup connect answered: ${ANSWER}`);
      expect(agent.promptSecret).not.toHaveBeenCalled();
    });

    it('passes on the answer for a profile already connected, with its condition', async () => {
      const ALREADY = '"books" is already connected. Show the user this link only if they want to authorize again: https://lynox.example/api/oauth/connect/books\n\nA new authorization replaces the stored token.';
      vi.spyOn(apiSetupTool, 'handler').mockResolvedValue(ALREADY);
      const out = await askSecretTool.handler({ name: 'BOOKS_ACCESS_TOKEN', prompt: 'p' }, withTools(['api_setup']));
      expect(out).toContain('give the user the sign-in link it contains, on the condition it states if it states one');
      expect(out.endsWith(`api_setup connect answered: ${ALREADY}`), 'the condition reaches the model word for word').toBe(true);
    });

    it('passes a refusal of connect on as its answer too', async () => {
      vi.spyOn(apiSetupTool, 'handler').mockResolvedValue('Error: profile "books" cannot be authorized now: no ORIGIN.');
      const out = await askSecretTool.handler({ name: 'BOOKS_ACCESS_TOKEN', prompt: 'p' }, withTools(['api_setup']));
      expect(out).toContain('api_setup connect answered: Error: profile "books" cannot be authorized now: no ORIGIN.');
    });

    it.each([
      ['connect throws', () => vi.spyOn(apiSetupTool, 'handler').mockRejectedValue(new Error('boom')), ['api_setup']],
      ['connect answers nothing', () => vi.spyOn(apiSetupTool, 'handler').mockResolvedValue('  '), ['api_setup']],
    ] as const)('falls back to the sentence without an answer when %s', async (_label, arm, tools) => {
      arm();
      const out = await askSecretTool.handler({ name: 'BOOKS_ACCESS_TOKEN', prompt: 'p' }, withTools([...tools]));
      expect(out).toBe(FALLBACK);
    });

    it('asks connect for the profile holding a grant another one shares, not for the sharing one', async () => {
      const connect = vi.spyOn(apiSetupTool, 'handler').mockResolvedValue(ANSWER);
      const owner = { ...books, base_url: 'https://api.bexio.com/2.0' } as ApiProfile;
      const member = { ...books, id: 'books-three', name: 'books 3', base_url: 'https://api.bexio.com/3.0', auth: { type: 'oauth2', oauth: { preset_id: 'bexio', grant_type: 'refresh_token', refresh_token_key: 'BOOKS_REFRESH_TOKEN' } } } as unknown as ApiProfile;
      const agent = { ...agentWith([], [], [owner, member], vi.fn()), getAvailableTools: () => [{ definition: { name: 'api_setup' } }] } as unknown as IAgent;
      const out = await askSecretTool.handler({ name: 'BOOKS_THREE_ACCESS_TOKEN', prompt: 'p' }, agent);
      expect(connect.mock.calls[0]![0], 'connecting the member alone would end the sharing').toEqual({ action: 'connect', id: 'books' });
      expect(out).toContain('lynox has already asked api_setup to connect profile "books"');
    });

    it('does not run connect for an agent that may not call api_setup itself', async () => {
      const connect = vi.spyOn(apiSetupTool, 'handler').mockResolvedValue(ANSWER);
      const out = await askSecretTool.handler({ name: 'BOOKS_ACCESS_TOKEN', prompt: 'p' }, withTools(['ask_secret']));
      expect(connect).not.toHaveBeenCalled();
      expect(out).toBe(FALLBACK);
    });

    it('does not run connect for a scoped sub-agent whose scope leaves the slot out', async () => {
      const connect = vi.spyOn(apiSetupTool, 'handler').mockResolvedValue(ANSWER);
      const agent = withTools(['ask_secret', 'api_setup']);
      const scoped = (scope: string[]): IAgent => ({ ...agent, secretStore: scopeSecretStore(agent.secretStore as never, scope) }) as IAgent;
      const out = await askSecretTool.handler({ name: 'BOOKS_ACCESS_TOKEN', prompt: 'p' }, scoped(['OTHER_KEY']));
      expect(connect, 'a name outside the scope starts nothing').not.toHaveBeenCalled();
      expect(out).not.toContain('api_setup connect answered');
      expect(agent.promptSecret).not.toHaveBeenCalled();
      // Control: inside the scope, the same slot is sent to connect as for any session.
      await askSecretTool.handler({ name: 'BOOKS_ACCESS_TOKEN', prompt: 'p' }, scoped(['BOOKS_ACCESS_TOKEN']));
      expect(connect).toHaveBeenCalledTimes(1);
    });
  });

  it('collect: a refresh slot a built-in provider\'s profile configures is refused like the derived ones', async () => {
    // The one name `tokenSlotNames` holds and the grant's own names do not.
    const books = {
      id: 'books', name: 'books', base_url: 'https://api.bexio.com', description: 'bexio',
      auth: { type: 'oauth2', oauth: { preset_id: 'bexio', grant_type: 'refresh_token', refresh_token_key: 'BOOKS_RT' } },
    } as unknown as ApiProfile;
    const promptSecret = vi.fn().mockResolvedValue('saved');
    const out = await askSecretTool.handler({ name: 'BOOKS_RT', prompt: 'p' }, agentWith([], [], [books], promptSecret));
    expect(out).toContain('"BOOKS_RT" is a token slot of a profile on the built-in "bexio" provider');
    expect(promptSecret).not.toHaveBeenCalled();
  });

  it('collect: a scoped child gets the scope answer for a built-in provider\'s slot outside its scope, and the provider answer inside it', async () => {
    const books = {
      id: 'books', name: 'books', base_url: 'https://api.bexio.com', description: 'bexio',
      auth: { type: 'oauth2', oauth: { preset_id: 'bexio', grant_type: 'refresh_token' } },
    } as unknown as ApiProfile;
    const name = accessTokenKey('books');
    const promptSecret = vi.fn().mockResolvedValue('saved');
    const child = (scope: string[]): IAgent => {
      const agent = agentWith([], [], [books], promptSecret);
      return { ...agent, secretStore: scopeSecretStore(agent.secretStore as never, scope) } as IAgent;
    };
    const outside = await askSecretTool.handler({ name, prompt: 'p' }, child([FREE]));
    expect(outside).toContain("token slot outside this agent's vault scope");
    expect(outside).not.toContain('built-in "bexio" provider');
    const inside = await askSecretTool.handler({ name, prompt: 'p' }, child([name]));
    expect(inside).toContain('built-in "bexio" provider');
    expect(promptSecret).not.toHaveBeenCalled();
  });

  it('a long profile name is cut before it is escaped, so no entity is cut in half', async () => {
    const angled = { ...shop, name: '<'.repeat(70) } as unknown as ApiProfile;
    const out = await askSecretTool.handler({ action: 'list' }, agentWith(['SHOP_RT'], [], [angled]));
    expect(out).toContain(`1 for profile "${'&lt;'.repeat(63)}…"`);
  });

  it('a profile name cannot end its quote, open a tag, or carry invisible characters', async () => {
    const hostile = { ...shop, name: 'shop" secret:FREE_KEY <x>\u{E0041}\u2060end' } as unknown as ApiProfile;
    const out = await askSecretTool.handler({ action: 'list' }, agentWith(['SHOP_RT'], [], [hostile]));
    expect(out).toContain('1 for profile "shop\\" secret:FREE_KEY &lt;x>end"');
    const collect = await askSecretTool.handler({ name: 'SHOP_RT', prompt: 'p' }, agentWith(['SHOP_RT'], [], [hostile]));
    expect(collect).toContain('(profile "shop\\" secret:FREE_KEY &lt;x>end")');
  });
});

describe('askSecretTool — a sub-agent with a secret_scope asks only for names inside it', () => {
  const cleanSecretEnv = (): void => {
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('LYNOX_SECRET_')) delete process.env[key];
    }
  };
  beforeEach(cleanSecretEnv);
  afterEach(cleanSecretEnv);

  const collect = (store: unknown, name: string) => {
    const promptSecret = vi.fn().mockResolvedValue('saved');
    const agent = makeAgent({ promptSecret, secretStore: store as IAgent['secretStore'] });
    return askSecretTool.handler({ name, prompt: 'Enter the key' }, agent).then((result) => ({ result, promptSecret }));
  };

  it('opens no dialog for a stored key outside its scope, so nothing the user enters replaces it', async () => {
    process.env['LYNOX_SECRET_STRIPE_API_KEY'] = 'sk-stripe-stored';
    const { result, promptSecret } = await collect(scopeSecretStore(new SecretStore(), ['OTHER_KEY']), 'STRIPE_API_KEY');
    expect(promptSecret).not.toHaveBeenCalled();
    expect(result).toContain('outside this sub-agent\'s secret_scope');
    expect(result).not.toContain('sk-stripe-stored');
  });

  it('answers a name outside its scope the same whether it is stored or not', async () => {
    const absent = await collect(scopeSecretStore(new SecretStore(), ['OTHER_KEY']), 'STRIPE_API_KEY');
    process.env['LYNOX_SECRET_STRIPE_API_KEY'] = 'sk-stripe-stored';
    const stored = await collect(scopeSecretStore(new SecretStore(), ['OTHER_KEY']), 'STRIPE_API_KEY');
    expect(absent.promptSecret).not.toHaveBeenCalled();
    expect(stored.result).toBe(absent.result);
  });

  it('still asks for a name inside its scope that is not stored yet', async () => {
    const { result, promptSecret } = await collect(scopeSecretStore(new SecretStore(), ['STRIPE_API_KEY']), 'STRIPE_API_KEY');
    expect(promptSecret).toHaveBeenCalledTimes(1);
    expect(result).toContain('saved securely');
  });

  it('asks again for a stored name inside its scope, as the owner may (the overwrite path)', async () => {
    process.env['LYNOX_SECRET_STRIPE_API_KEY'] = 'sk-stripe-stored';
    const { promptSecret } = await collect(scopeSecretStore(new SecretStore(), ['STRIPE_API_KEY']), 'STRIPE_API_KEY');
    expect(promptSecret).toHaveBeenCalledTimes(1);
  });

  it('CONTROL: an agent without a scope is unchanged — asked again for a stored name, pointed at it for a re-spelling', async () => {
    process.env['LYNOX_SECRET_STRIPE_API_KEY'] = 'sk-stripe-stored';
    process.env['LYNOX_SECRET_ZAI_API_KEY'] = 'sk-zai-stored';
    const same = await collect(new SecretStore(), 'STRIPE_API_KEY');
    expect(same.promptSecret).toHaveBeenCalledTimes(1);
    const respelled = await collect(new SecretStore(), 'Z_AI_API_KEY');
    expect(respelled.promptSecret).not.toHaveBeenCalled();
    expect(respelled.result).toContain('secret:ZAI_API_KEY');
  });
});
