/**
 * Where the engine meets the Google connection's epochs: the mint a stored token waits for, the
 * record of Google's refusal, the record of a person's removal, and the boot's close and backfill.
 *
 * The statements live in `grant-ledger.ts` (epochs) and `connection-erasure.ts` (records); this
 * module only decides which of them runs, and when. Every record it leads to is `closing`.
 */
import type Database from 'better-sqlite3';
import type { SecretVault } from './secret-vault.js';
import type { GoogleMintRequest } from '../integrations/google/google-auth.js';
import { GOOGLE_OAUTH_TOKENS_KEY } from '../integrations/google/vault-keys.js';
import { GrantLedger } from './grant-ledger.js';
import { processErrorText } from './error-egress.js';
import {
  closeGoogleEndedUnseen, closeGoogleOnProviderRefusal, closeGoogleRemoval, googleEpochOpen, googleRefusalOfLiveEpoch, mintGoogleGrant,
  type GoogleCloseResult, type GoogleRemovalCause,
} from './connection-erasure.js';

/** What the ledger needs of the engine's Google credential. `GoogleAuth` has it. */
export interface GoogleGrantHolder {
  /** Whether a user token is held (loaded from the vault, or stored since). */
  readonly holdsGrant: boolean;
  /** The ledger grant of that token, if it carries one. */
  readonly grantId: string | undefined;
  /** Write a grant onto the held token, through its one vault write; restores the token on a throw. */
  storeGrantId(grantId: string): void;
}

/** The vault, as far as the boot reads it: whether the token's entry is present, without decrypting it. */
export type GoogleTokenVault = Pick<SecretVault, 'has'>;

const NO_ENGINE_DB = 'engine.db is not available';

/**
 * The engine's answer to `GoogleAuth`'s `mintGrant`: a grant in the ledger, with its epoch, in one
 * engine.db transaction. Throws without engine.db; the credential then stores the token without a
 * grant and the next boot with engine.db gives it one.
 */
export function googleMintHandler(db: () => Database.Database | null): (request: GoogleMintRequest) => string | null {
  return (request) => {
    const engineDb = db();
    if (engineDb === null) throw new Error(`${NO_ENGINE_DB}; the grant is not recorded`);
    return mintGoogleGrant(engineDb, request.reason, request.previousGrantId, new Date());
  };
}

/**
 * The engine's answer to `GoogleAuth`'s `onProviderRevoked`: the `provider_revoked` record, by the
 * grant of the refused token, unless the newer token's grant goes on in the same open epoch
 * (`googleRefusalOfLiveEpoch`). Throws without engine.db; the boot closes the epoch then.
 */
export function googleProviderRevokedHandler(db: () => Database.Database | null): (grantId: string | undefined, liveGrantId: string | undefined) => void {
  return (grantId, liveGrantId) => {
    const engineDb = db();
    if (engineDb === null) throw new Error(`${NO_ENGINE_DB}; the refusal is not recorded`);
    if (googleRefusalOfLiveEpoch(engineDb, grantId, liveGrantId)) {
      process.stderr.write('[lynox:google] Google refused an outdated copy of a grant whose epoch goes on under the stored token; nothing is recorded.\n');
      return;
    }
    closeGoogleOnProviderRefusal(engineDb, grantId, new Date());
  };
}

/** What a removal's record came to. */
export type GoogleRemovalOutcome = GoogleCloseResult | 'nothing to record' | 'not recorded';

/**
 * The record of a person's removal of the Google connection (the owner's revoke, the control
 * plane's alias of it, the switch back to another client), written before the removal itself runs
 * and by the grant read here, synchronously, before the caller awaits anything.
 *
 * No record only when there is nothing to remove: the credential holds no token, the vault holds
 * none, and no Google epoch is open. Best effort: without engine.db, or when the write throws, it
 * logs and returns, and the removal goes on. The boot closes the epoch then, `ended_unseen`.
 */
export function recordGoogleRemoval(
  engineDb: Database.Database | null,
  vault: GoogleTokenVault | null,
  google: GoogleGrantHolder,
  cause: GoogleRemovalCause,
  principal: 'owner' | 'cp',
  now: Date,
): GoogleRemovalOutcome {
  const grantId = google.grantId;
  if (engineDb === null) {
    process.stderr.write(`[lynox:google] The ${cause} of the Google connection is not recorded: ${NO_ENGINE_DB}. The next boot closes its epoch.\n`);
    return 'not recorded';
  }
  try {
    if (!google.holdsGrant && !(vault?.has(GOOGLE_OAUTH_TOKENS_KEY) ?? false) && !googleEpochOpen(engineDb)) return 'nothing to record';
    return closeGoogleRemoval(engineDb, cause, principal, grantId, now);
  } catch (err: unknown) {
    process.stderr.write(`[lynox:google] The ${cause} of the Google connection is not recorded: ${processErrorText(err)}. The next boot closes its epoch.\n`);
    return 'not recorded';
  }
}

/** What the boot did to the Google epochs. */
export type GoogleEpochBootOutcome =
  | 'no vault'
  | 'closed'
  | 'nothing open'
  | 'not loaded'
  | 'kept'
  | 'backfilled';

/**
 * The boot's Google part, run after the engine's credential is built and before anything can
 * refresh its token. Three cases, kept apart:
 *  1. a vault is attached and holds no token entry: the open epoch, if any, closes `ended_unseen`
 *     by `system`. No credential is needed for that.
 *  2. the entry is present and a credential loaded it: the open epoch stays open when the token's
 *     grant lies in it; otherwise it closes `ended_unseen`, and the token gets a new `backfill`
 *     grant and epoch, written into its vault entry inside the mint's transaction.
 *  3. the entry is present but loads into no credential (it cannot be decrypted, does not parse,
 *     or builds none): nothing is opened or closed, and a line says which.
 * No vault attached counts as "does not load": a token that may still exist is never closed.
 */
export function runGoogleEpochBoot(
  engineDb: Database.Database,
  vault: GoogleTokenVault | null,
  google: GoogleGrantHolder | null,
  now: Date,
): GoogleEpochBootOutcome {
  if (vault === null) {
    process.stderr.write('[lynox:google] No vault is attached: the Google epochs are left as they are.\n');
    return 'no vault';
  }
  if (!vault.has(GOOGLE_OAUTH_TOKENS_KEY)) return closeGoogleEndedUnseen(engineDb, now) === null ? 'nothing open' : 'closed';
  if (google === null) {
    process.stderr.write('[lynox:google] A Google token is stored but builds no credential: the Google epochs are left as they are.\n');
    return 'not loaded';
  }
  if (!google.holdsGrant) {
    process.stderr.write('[lynox:google] The stored Google token does not load (it cannot be decrypted or does not parse): the Google epochs are left as they are.\n');
    return 'not loaded';
  }
  const grantId = google.grantId;
  const ledger = new GrantLedger(engineDb);
  if (grantId !== undefined && ledger.grantInOpenEpoch(grantId, 'google')) return 'kept';
  closeGoogleEndedUnseen(engineDb, now);
  if (grantId !== undefined) {
    const earlier = ledger.closedEpochOf(grantId, 'google');
    if (earlier !== undefined) {
      process.stderr.write(`[lynox:google] The stored Google token belongs to the closed epoch ${earlier.epochId} (${earlier.cause ?? 'cause unknown'}); it gets a new epoch.\n`);
    }
  }
  mintGoogleGrant(engineDb, 'backfill', undefined, now, (minted) => { google.storeGrantId(minted); });
  return 'backfilled';
}
