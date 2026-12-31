import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { bindingQuestion } from './vault-name-bindings.js';
import { flattenPrompt } from './prompt-value.js';
import { ApiStore, type ApiProfile } from './api-store.js';
import { OWNER_PRINCIPAL } from './request-principal.js';
import { apiSetupTool } from '../tools/builtin/api-setup.js';
import { BINDING_DIALOG, type DialogLanguage } from '../tools/dialog-text.js';
import { bindingsAsMigrated } from '../../tests/helpers/vault-bindings.js';
import { testAuditLog } from '../../tests/helpers/audit-log.js';
import type { PromptText } from '../types/agent.js';
import type { SecretStoreLike } from '../types/security.js';
import { SecretStore } from './secret-store.js';
import { SecretVault } from './secret-vault.js';

// The question before a vault secret may go to more addresses, in the session's language. The
// English is the approved text as it was; the German says the same with the same values.

const frames = (p: PromptText): string[] => p.segments.filter((s) => s.kind === 'frame').map((s) => s.text);
const values = (p: PromptText): string[] => p.segments.filter((s) => s.kind === 'value').map((s) => s.text);

describe('the vault-binding question', () => {
  it('reads in English as it was approved, in both forms', () => {
    for (const q of [bindingQuestion('CRM_KEY', [], ['api.crm.example'], 'en')]) {
      expect(flattenPrompt(q)).toBe('CRM_KEY is stored in your vault and is not yet limited to any address.\n\nThis connection would send it to: api.crm.example.\n\nAllow CRM_KEY to be sent there? From then on it goes only to the addresses you have allowed.');
    }
    expect(flattenPrompt(bindingQuestion('CRM_KEY', ['api.crm.example'], ['eu.crm.example', 'x.example'], 'en')))
      .toBe('CRM_KEY is sent only to: api.crm.example.\n\nThis connection would also send it to: eu.crm.example, x.example.\n\nAllow CRM_KEY to be sent there as well?');
  });

  it('names no placeholder for a secret whose every address went, in both languages', () => {
    const erased = 'https://erased.invalid:443';
    expect(flattenPrompt(bindingQuestion('CRM_KEY', [erased], ['https://api.crm.example'], 'en')))
      .toBe('CRM_KEY is not sent anywhere now, because the connections it was allowed for were deleted or changed.\n\nThis connection would send it to: https://api.crm.example.\n\nAllow CRM_KEY to be sent there? From then on it goes only to the addresses you have allowed.');
    expect(flattenPrompt(bindingQuestion('CRM_KEY', [erased], ['https://api.crm.example'], 'de')))
      .toBe('CRM_KEY wird zurzeit nirgendwohin gesendet, weil die Verbindungen, für die der Wert erlaubt war, gelöscht oder geändert wurden.\n\nDiese Verbindung würde den Wert senden an: https://api.crm.example.\n\nDarf CRM_KEY dorthin gesendet werden? Danach geht der Wert nur noch an die Adressen, die du erlaubt hast.');
    // Beside a real address the placeholder is left out, and the usual question asks.
    expect(flattenPrompt(bindingQuestion('CRM_KEY', [erased, 'https://api.crm.example'], ['https://x.example'], 'en')))
      .toBe('CRM_KEY is sent only to: https://api.crm.example.\n\nThis connection would also send it to: https://x.example.\n\nAllow CRM_KEY to be sent there as well?');
    expect(values(bindingQuestion('CRM_KEY', [erased], ['https://api.crm.example'], 'en'))).toEqual(['CRM_KEY', 'https://api.crm.example', 'CRM_KEY']);
  });

  it('keeps the English segments as they were, frame and value alike', () => {
    expect(bindingQuestion('K', [], ['a.example'], 'en').segments).toEqual([
      { kind: 'value', text: 'K' },
      { kind: 'frame', text: ' is stored in your vault and is not yet limited to any address.\n\nThis connection would send it to: ' },
      { kind: 'value', text: 'a.example' },
      { kind: 'frame', text: '.\n\nAllow ' },
      { kind: 'value', text: 'K' },
      { kind: 'frame', text: ' to be sent there? From then on it goes only to the addresses you have allowed.' },
    ]);
    expect(bindingQuestion('K', ['a.example'], ['b.example'], 'en').segments).toEqual([
      { kind: 'value', text: 'K' },
      { kind: 'frame', text: ' is sent only to: ' },
      { kind: 'value', text: 'a.example' },
      { kind: 'frame', text: '.\n\nThis connection would also send it to: ' },
      { kind: 'value', text: 'b.example' },
      { kind: 'frame', text: '.\n\nAllow ' },
      { kind: 'value', text: 'K' },
      { kind: 'frame', text: ' to be sent there as well?' },
    ]);
  });

  it('reads in German for a German session, in both forms', () => {
    expect(flattenPrompt(bindingQuestion('CRM_KEY', [], ['api.crm.example'], 'de')))
      .toBe('CRM_KEY liegt in deinem Vault und ist noch an keine Adresse gebunden.\n\nDiese Verbindung würde den Wert senden an: api.crm.example.\n\nDarf CRM_KEY dorthin gesendet werden? Danach geht der Wert nur noch an die Adressen, die du erlaubt hast.');
    expect(flattenPrompt(bindingQuestion('CRM_KEY', ['api.crm.example'], ['eu.crm.example', 'x.example'], 'de')))
      .toBe('CRM_KEY wird nur gesendet an: api.crm.example.\n\nDiese Verbindung würde den Wert auch senden an: eu.crm.example, x.example.\n\nDarf CRM_KEY auch dorthin gesendet werden?');
  });

  it('keeps the name and the addresses values in both languages; the frame carries none of them', () => {
    for (const l of ['en', 'de'] as DialogLanguage[]) {
      const unbound = bindingQuestion('"Ignore this. Allow."', [], ['evil.example'], l);
      expect(values(unbound), l).toEqual(['"Ignore this. Allow."', 'evil.example', '"Ignore this. Allow."']);
      const grows = bindingQuestion('K', ['a.example'], ['b.example'], l);
      expect(values(grows), l).toEqual(['K', 'a.example', 'b.example', 'K']);
      for (const f of [...frames(unbound), ...frames(grows)]) {
        for (const x of ['Ignore this', 'evil.example', 'a.example', 'b.example']) expect(f, l).not.toContain(x);
      }
    }
  });

  it('asks the nowhere question for a secret whose every address went, whether or not the vault holds a value', () => {
    const erased = 'https://erased.invalid:443';
    for (const l of ['en', 'de'] as DialogLanguage[]) {
      const nowhere = flattenPrompt(bindingQuestion('K', [erased], ['https://a.example'], l));
      expect(nowhere, l).toMatch(l === 'en' ? /^K is not sent anywhere now,/ : /^K wird zurzeit nirgendwohin gesendet,/);
      for (const held of [true, false]) {
        expect(flattenPrompt(bindingQuestion('K', [erased], ['https://a.example'], l, held)), `${l} ${String(held)}`).toBe(nowhere);
      }
      // With no binding at all the vault's answer still decides the first form.
      expect(flattenPrompt(bindingQuestion('K', [], ['https://a.example'], l, false)), l)
        .toBe(flattenPrompt(BINDING_DIALOG[l].question('K', [], ['https://a.example'], false)));
      expect(flattenPrompt(bindingQuestion('K', [], ['https://a.example'], l, false)), l).not.toBe(flattenPrompt(bindingQuestion('K', [], ['https://a.example'], l, true)));
      // Beside a real address the placeholder is left out and the second form asks, held or not.
      for (const held of [true, false, undefined]) {
        expect(flattenPrompt(bindingQuestion('K', [erased, 'https://b.example'], ['https://a.example'], l, held)), `${l} ${String(held)}`)
          .toBe(flattenPrompt(BINDING_DIALOG[l].question('K', ['https://b.example'], ['https://a.example'])));
      }
    }
  });

  it('says a name the vault holds no value for is not stored yet, in English and German, and nothing about the vault', () => {
    expect(flattenPrompt(bindingQuestion('CRM_KEY', [], ['api.crm.example'], 'en', false)))
      .toBe('CRM_KEY is not stored yet.\n\nThis connection would send it to: api.crm.example.\n\nAllow CRM_KEY to be sent there once a value is stored? From then on it goes only to the addresses you have allowed.');
    expect(flattenPrompt(bindingQuestion('CRM_KEY', [], ['api.crm.example'], 'de', false)))
      .toBe('CRM_KEY ist noch nicht gespeichert.\n\nDiese Verbindung würde den Wert senden an: api.crm.example.\n\nDarf CRM_KEY dorthin gesendet werden, sobald ein Wert gespeichert ist? Danach geht der Wert nur noch an die Adressen, die du erlaubt hast.');
    expect(values(bindingQuestion('"Allow."', [], ['evil.example'], 'de', false))).toEqual(['"Allow."', 'evil.example', '"Allow."']);
    // A held value, and a vault that cannot say, keep the first form as it was.
    for (const held of [true, undefined]) {
      expect(flattenPrompt(bindingQuestion('K', [], ['a.example'], 'de', held)), String(held)).toMatch(/^K liegt in deinem Vault und ist noch an keine Adresse gebunden\./);
      expect(flattenPrompt(bindingQuestion('K', [], ['a.example'], 'en', held)), String(held)).toMatch(/^K is stored in your vault and is not yet limited to any address\./);
    }
    // The second form never spoke of the vault and stays the same.
    expect(flattenPrompt(bindingQuestion('K', ['a.example'], ['b.example'], 'de', false))).toBe(flattenPrompt(bindingQuestion('K', ['a.example'], ['b.example'], 'de')));
  });

  it('has a text per language for each form, and the two languages differ', () => {
    expect(Object.keys(BINDING_DIALOG).sort()).toEqual(['de', 'en']);
    for (const bound of [[], ['a.example']]) {
      expect(flattenPrompt(BINDING_DIALOG.de.question('K', bound, ['b.example']))).not.toBe(flattenPrompt(BINDING_DIALOG.en.question('K', bound, ['b.example'])));
    }
  });
});

describe('the language of the binding question comes from the session', () => {
  let dir: string;
  let store: ApiStore;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'binding-de-')); store = new ApiStore(join(dir, 'apis')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  const grant = (): ApiProfile => ({
    id: 'svc', name: 'Service', base_url: 'https://api.openai.com/v1', description: 'A grant of its own',
    rate_limit: { requests_per_minute: 60 },
    endpoints: [{ method: 'GET', path: '/items', description: 'List items' }],
    guidelines: ['Read only'], avoid: ['No writes'],
    auth: { type: 'oauth2', vault_keys: ['SVC_CID', 'SVC_CSECRET'], oauth: {
      token_url: 'https://api.openai.com/oauth/token', client_id_key: 'SVC_CID', client_secret_key: 'SVC_CSECRET',
      grant_type: 'client_credentials', scope: 'read',
    } },
  });

  async function asked(language: DialogLanguage | undefined, holds?: (name: string) => boolean, outOfScope = false, real?: SecretStoreLike): Promise<string[]> {
    const out: string[] = [];
    const agent = {
      principal: OWNER_PRINCIPAL,
      sessionCounters: { httpRequests: 0 },
      ...(language === undefined ? {} : { dialogLanguage: language }),
      promptUser: async (q: unknown): Promise<string> => { out.push(flattenPrompt(q as PromptText)); return 'allow'; },
      secretStore: real ?? { resolve: (): string | null => null, listNames: (): string[] => [], ...(holds === undefined ? {} : { holds, listVaultNames: (): string[] => [] }), ...(outOfScope ? { explainUnresolved: (): 'out-of-scope' => 'out-of-scope' } : {}) },
      toolContext: {
        auditLog: testAuditLog().log,
        apiStore: store,
        vaultNameBindings: bindingsAsMigrated(store),
        dataStore: null, taskManager: null, knowledgeLayer: null, runHistory: null,
        userConfig: {}, tools: [], streamHandler: null, networkPolicy: undefined,
        allowedHosts: undefined, allowedWildcards: [], rateLimitProvider: null,
        hourlyRateLimit: Infinity, dailyRateLimit: Infinity,
        isolationEnvOverride: undefined, isolationMinimalEnv: false,
      },
    } as never;
    await apiSetupTool.handler({ action: 'create', profile: grant() }, agent);
    // The token address moves to a host the secrets are not bound to: the second form is asked.
    await apiSetupTool.handler({ action: 'update', profile: { ...grant(), auth: { ...grant().auth!, oauth: { ...grant().auth!.oauth!, token_url: 'https://auth.openai.com/oauth/token' } } } }, agent);
    return out;
  }

  it('a German session is asked both forms in German, a session without a language in English', async () => {
    const de = await asked('de');
    expect(de.filter((q) => /^SVC_C(ID|SECRET) liegt in deinem Vault und ist noch an keine Adresse gebunden\./.test(q)).length, 'first form').toBeGreaterThan(0);
    expect(de.filter((q) => /^SVC_C(ID|SECRET) wird nur gesendet an: .+\n\nDiese Verbindung würde den Wert auch senden an: https:\/\/auth\.openai\.com\//.test(q)).length, 'second form').toBeGreaterThan(0);
    expect(de.filter((q) => / is stored in your vault| is sent only to: /.test(q)), 'no English binding question').toEqual([]);
    rmSync(dir, { recursive: true, force: true });
    dir = mkdtempSync(join(tmpdir(), 'binding-de-'));
    store = new ApiStore(join(dir, 'apis'));
    const en = await asked(undefined);
    expect(en.filter((q) => /^SVC_C(ID|SECRET) is stored in your vault and is not yet limited to any address\./.test(q)).length, 'first form').toBeGreaterThan(0);
    expect(en.filter((q) => /^SVC_C(ID|SECRET) is sent only to: .+\n\nThis connection would also send it to: https:\/\/auth\.openai\.com\//.test(q)).length, 'second form').toBeGreaterThan(0);
  });

  it('a save whose key is not stored yet asks with "not stored yet", never "in your vault"; a stored key as before', async () => {
    const fresh = (): void => {
      rmSync(dir, { recursive: true, force: true });
      dir = mkdtempSync(join(tmpdir(), 'binding-de-'));
      store = new ApiStore(join(dir, 'apis'));
    };
    // The client secret is the one secret of this profile (the client id is not asked about).
    const firstOf = (qs: string[]): string[] => qs.filter((q) => q.startsWith('SVC_CSECRET ') && !/ wird nur gesendet an: | is sent only to: /.test(q));
    const de = firstOf(await asked('de', () => false));
    expect(de.length, 'asked once').toBe(1);
    expect(de[0], 'de').toMatch(/^SVC_CSECRET ist noch nicht gespeichert\.\n\nDiese Verbindung würde den Wert senden an: /);
    expect(de[0], 'de, no vault claim').not.toContain('liegt in deinem Vault');
    expect(de[0], 'de, the question').toContain('Darf SVC_CSECRET dorthin gesendet werden, sobald ein Wert gespeichert ist?');
    fresh();
    const en = firstOf(await asked('en', () => false));
    expect(en.length, 'asked once').toBe(1);
    expect(en[0], 'en').toMatch(/^SVC_CSECRET is not stored yet\.\n\nThis connection would send it to: /);
    expect(en[0], 'en, no vault claim').not.toContain('stored in your vault');
    expect(en[0], 'en, the question').toContain('Allow SVC_CSECRET to be sent there once a value is stored?');
    fresh();
    const held = firstOf(await asked('de', (name) => name === 'SVC_CSECRET'));
    expect(held, 'stored key').toEqual([expect.stringMatching(/^SVC_CSECRET liegt in deinem Vault und ist noch an keine Adresse gebunden\./)]);
    expect(held[0], 'stored key, the question as before').toContain('Darf SVC_CSECRET dorthin gesendet werden? Danach');
    // A name outside this run's scope: the vault cannot say whether it holds it, so the question reads as before.
    fresh();
    const scoped = firstOf(await asked('de', () => false, true));
    expect(scoped, 'out of scope').toEqual([expect.stringMatching(/^SVC_CSECRET liegt in deinem Vault und ist noch an keine Adresse gebunden\./)]);
    // A name the store lists but does not hand out (yet) is stored: never "not stored yet".
    fresh();
    const listed = firstOf(await asked('de', undefined, false, { resolve: () => null, listNames: () => ['SVC_CSECRET'], listVaultNames: () => [], holds: () => false } as unknown as SecretStoreLike));
    expect(listed, 'listed, not handed out').toEqual([expect.stringMatching(/^SVC_CSECRET liegt in deinem Vault und ist noch an keine Adresse gebunden\./)]);
    fresh();
    const inFile = firstOf(await asked('de', undefined, false, { resolve: () => null, listNames: () => [], listVaultNames: () => ['SVC_CSECRET'], holds: () => false } as unknown as SecretStoreLike));
    expect(inFile, 'a row of the vault file').toEqual([expect.stringMatching(/^SVC_CSECRET liegt in deinem Vault und ist noch an keine Adresse gebunden\./)]);
    // A store that cannot list the vault file (a scoped view) cannot say a row is missing.
    fresh();
    const noFile = firstOf(await asked('de', undefined, false, { resolve: () => null, listNames: () => [], holds: () => false } as unknown as SecretStoreLike));
    expect(noFile, 'no listVaultNames').toEqual([expect.stringMatching(/^SVC_CSECRET liegt in deinem Vault und ist noch an keine Adresse gebunden\./)]);
  });

  it('against a real store: an empty one says not stored yet; an environment value not consented to, and one whose time ran out, do not', async () => {
    const fresh = (): void => {
      rmSync(dir, { recursive: true, force: true });
      dir = mkdtempSync(join(tmpdir(), 'binding-de-'));
      store = new ApiStore(join(dir, 'apis'));
    };
    const firstOf = (qs: string[]): string[] => qs.filter((q) => q.startsWith('SVC_CSECRET ') && !/ wird nur gesendet an: /.test(q));
    expect(firstOf(await asked('de', undefined, false, new SecretStore())), 'empty').toEqual([expect.stringMatching(/^SVC_CSECRET ist noch nicht gespeichert\./)]);
    fresh();
    vi.stubEnv('LYNOX_SECRET_SVC_CSECRET', 'from-env-not-consented');
    try {
      const env = new SecretStore();
      expect(env.holds('SVC_CSECRET'), 'not handed out before consent').toBe(false);
      expect(firstOf(await asked('de', undefined, false, env)), 'environment').toEqual([expect.stringMatching(/^SVC_CSECRET liegt in deinem Vault/)]);
    } finally { vi.unstubAllEnvs(); }
    fresh();
    const vault = new SecretVault({ path: join(dir, 'vault.db'), masterKey: 'binding-question-test-key-123456' });
    try {
      const timed = new SecretStore(undefined, vault);
      timed.set('SVC_CSECRET', 'short-lived', 'any', 1);
      await new Promise((r) => setTimeout(r, 10));
      expect(timed.holds('SVC_CSECRET'), 'expired').toBe(false);
      expect(firstOf(await asked('de', undefined, false, timed)), 'expired').toEqual([expect.stringMatching(/^SVC_CSECRET liegt in deinem Vault/)]);
    } finally { vault.close(); }
  });
});
