import { describe, it, expect } from 'vitest';
import { profileForReader, secretsForProfile, type ReadCtx } from './profile-secret-view.js';
import { accessTokenKey, type ApiProfile } from './api-store.js';
import type { SecretStoreLike } from '../types/index.js';
import { MANDATE_TAG_PREFIX, OWNER_PRINCIPAL, type RequestPrincipal } from './request-principal.js';

// A stored profile is not re-checked when it loads, so its grant record can be anything a damaged
// row holds. One that is not an object reads as no grant at all: the view does not throw, shows no
// connection, and no reader gets a token through it that a profile without a grant would not give.
const TOKEN = accessTokenKey('crm-api');
const OTHER_TOKEN = accessTokenKey('other');
const NAMES = [TOKEN, OTHER_TOKEN, 'CRM_CLIENT_ID'];
const VALUES: Record<string, string> = { [TOKEN]: 'a-token', [OTHER_TOKEN]: 'b-token', CRM_CLIENT_ID: 'cid' };
const TAG = `${MANDATE_TAG_PREFIX}setup@example.org`;
const MANDATE_GRANT = { origin: 'callback', state: 'connected', connected_by: TAG, connected_mandate_id: 'M-1' };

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
const OTHER_MANDATE: RequestPrincipal = { kind: 'mandate', email: 'other@example.org', mandateId: 'M-2' } as RequestPrincipal;
const CP_ADMIN: RequestPrincipal = { kind: 'cp-admin' } as RequestPrincipal;
const READERS: [string, RequestPrincipal][] = [['owner', OWNER_PRINCIPAL], ['a person with access', MANDATE], ['the control plane', CP_ADMIN]];
const ALL_READERS: [string, RequestPrincipal][] = [...READERS, ['another person with access', OTHER_MANDATE]];
const ctx = (principal: RequestPrincipal): ReadCtx => ({ principal, ends: { isLive: (id) => id === 'M-1' }, releases: null });

const crm = (grant?: unknown, createdBy?: string): ApiProfile => ({
  id: 'crm-api', name: 'CRM', base_url: 'https://crm.example/v1', description: 'd',
  ...(createdBy === undefined ? {} : { created_by: createdBy }),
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

  /**
   * What each reader resolves through the profile: its own token, another profile's, a client id.
   * Beside it stands a profile a person with access connected, so the view's checks run, for a
   * profile the owner wrote and for one a person with access wrote.
   */
  const resolved = (grant: unknown, createdBy: string | undefined): string[] => {
    const p = crm(grant, createdBy);
    const other = { ...crm(MANDATE_GRANT, TAG), id: 'other', name: 'Other' } as ApiProfile;
    return ALL_READERS.flatMap(([who, reader]) => {
      const view = secretsForProfile(vault(), p, { knownProfiles: () => [p, other] }, ctx(reader));
      return NAMES.map((n) => `${who} ${n}: ${String(view.resolve(n))}`);
    });
  };
  const WRITERS: [string, string | undefined][] = [['the owner', undefined], ['a person with access', TAG]];

  it.each([null, 5, 'x'])('%s: no reader resolves anything through it that a profile without a grant would not give', (grant) => {
    for (const [writer, createdBy] of WRITERS) expect(resolved(grant, createdBy), `written by ${writer}`).toEqual(resolved(undefined, createdBy));
  });

  it('control: a real grant a person with access connected does change what is resolved', () => {
    for (const [writer, createdBy] of WRITERS) expect(resolved(MANDATE_GRANT, createdBy), `written by ${writer}`).not.toEqual(resolved(undefined, createdBy));
    expect(resolved(undefined, undefined), 'without a grant the owner reads the token').toContain(`owner ${TOKEN}: a-token`);
  });
});
