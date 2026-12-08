import { describe, it, expect } from 'vitest';
import { profileForReader, secretsForProfile, type ReadCtx } from './profile-secret-view.js';
import { accessTokenKey, type ApiProfile } from './api-store.js';
import type { SecretStoreLike } from '../types/index.js';
import { OWNER_PRINCIPAL, type RequestPrincipal } from './request-principal.js';

// A stored profile is not re-checked when it loads, so its grant record can be anything a damaged
// row holds. One that is not an object reads as no grant at all: the view does not throw, shows no
// connection, and no reader gets a token through it that a profile without a grant would not give.
const TOKEN = accessTokenKey('crm-api');
const VALUES: Record<string, string> = { [TOKEN]: 'a-token' };

function vault(): SecretStoreLike {
  return {
    resolve: (n: string) => VALUES[n] ?? null,
    extractSecretNames: () => [],
    resolveSecretRefs: (input: unknown) => input,
    isEnvironmentSecret: () => false,
    listNames: () => Object.keys(VALUES),
  } as unknown as SecretStoreLike;
}

const MANDATE: RequestPrincipal = { kind: 'mandate', email: 'setup@example.org', mandateId: 'M-1' } as RequestPrincipal;
const CP_ADMIN: RequestPrincipal = { kind: 'cp-admin' } as RequestPrincipal;
const READERS: [string, RequestPrincipal][] = [['owner', OWNER_PRINCIPAL], ['a person with access', MANDATE], ['the control plane', CP_ADMIN]];
const ctx = (principal: RequestPrincipal): ReadCtx => ({ principal, ends: { isLive: (id) => id === 'M-1' }, releases: null });

const crm = (grant?: unknown): ApiProfile => ({
  id: 'crm-api', name: 'CRM', base_url: 'https://crm.example/v1', description: 'd',
  auth: { type: 'oauth2', oauth: { token_url: 'https://crm.example/oauth/token', client_id_key: 'CRM_CLIENT_ID', client_secret_key: 'CRM_CLIENT_SECRET' } },
  ...(grant === undefined ? {} : { oauth_grant: grant }),
} as ApiProfile);

describe('a grant record that is not an object', () => {
  it.each([null, 5, 'x'])('%s: every reader sees the profile as one without a grant, and no connection', (grant) => {
    for (const [who, reader] of READERS) {
      const shown = profileForReader(crm(grant), reader);
      expect(shown, who).toEqual(profileForReader(crm(), reader));
      expect(shown.oauth_grant, who).toBeUndefined();
    }
  });

  it.each([null, 5, 'x'])('%s: no reader resolves a token through it that a profile without a grant would not give', (grant) => {
    for (const [who, reader] of READERS) {
      const p = crm(grant); const bare = crm();
      const got = secretsForProfile(vault(), p, { knownProfiles: () => [p] }, ctx(reader)).resolve(TOKEN);
      const without = secretsForProfile(vault(), bare, { knownProfiles: () => [bare] }, ctx(reader)).resolve(TOKEN);
      expect(got, who).toBe(without);
      if (who === 'owner') expect(without, 'control: the owner reads the token of a profile without a grant').toBe('a-token');
    }
  });
});
