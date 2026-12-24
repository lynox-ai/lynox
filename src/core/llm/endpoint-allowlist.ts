/**
 * Endpoint allowlist for BYOK / custom-LLM-provider configurations.
 *
 * Context (Wave 5d, HN-launch hardening 2026-05-25):
 *   lynox supports user-configured `base_url` values (custom OpenAI-compatible
 *   proxies, self-hosted LiteLLM, vendor APIs not yet in our catalog). lynox
 *   cannot enumerate every endpoint a customer might configure in its DPA /
 *   sub-processor list (Prighter requires explicit listing), so a non-vetted
 *   URL would arguably make lynox a controller-side party to the third-party
 *   data-processing relationship.
 *
 *   This module is the single source of truth for "is this endpoint already
 *   on lynox's vetted sub-processor list?". Three call sites enforce it:
 *     1. Settings UI    — modal with disclosure + accept checkbox before save
 *     2. `api_setup`    — prompts the user out-of-band (`ask_user`) for
 *                         controller-responsibility acceptance before save;
 *                         fails closed (no self-approval by the agent)
 *     3. Engine boot    — refuses to start when env-driven custom endpoint
 *                         is not accompanied by LYNOX_CUSTOM_ENDPOINT_ACCEPTED
 *
 *   For non-allowlisted endpoints, captured user acceptance shifts the
 *   controller-responsibility for the third-party endpoint to the customer.
 *
 *   Critical timing window: zero custom endpoints are configured in production
 *   at landing time, so this is the clean implementation window — no existing
 *   users get broken.
 */

/**
 * Exact-match allowlist of vetted endpoints. These are providers lynox has
 * either contracted with directly (DPA in place) or are private-LAN /
 * localhost addresses where lynox bears no third-party-processor exposure.
 */
const ALLOWLISTED_HOSTS: ReadonlySet<string> = new Set<string>([
  'api.eu.mistral.ai',
  'api.mistral.ai',
  'api.anthropic.com',
  'api.openai.com',
  'api.groq.com',
  'api.together.xyz',
  'api.fireworks.ai',
  'aiplatform.googleapis.com',
  'localhost',
  '127.0.0.1',
  '0.0.0.0',
]);

/**
 * Private-LAN / on-premise names. Split out from the provider patterns because
 * the two carry different risk: a `.local` name resolves inside the operator's
 * own network and exposes nothing to a third party, whereas `*.openai.azure.com`
 * is a namespace ANY account can register — so a caller that must not vouch for
 * an attacker-registerable host can still safely vouch for these.
 *
 * Each pattern is prefix-anchored (`^`) or suffix-anchored (`$`) to defeat
 * suffix-spoof attacks like `evil.local.attacker.com`.
 *
 * WHAT MEMBERSHIP HERE DOES AND DOES NOT MEAN. "Exposes nothing to a third
 * party" above answers sub-processor exposure — the question this file was
 * built for. It says nothing about whether the address is REACHABLE, and it
 * carries no connect-time guarantee to whoever reads the set.
 *
 * That distinction is easy to lose because the consumers genuinely differ: some
 * reach the network through `assertHostPolicy` + `fetchPinned` and are guarded
 * at connect time, some only evaluate a URL and never fetch it, and the LLM
 * endpoint path performs no connect-time private-IP check at all (its
 * openai-compatible branch calls global `fetch` directly; its Anthropic branch
 * hands `baseURL` to the SDK without a fetch override). Deliberately not
 * enumerated further here: a list of who-guards-what goes stale silently, and
 * the point survives without it — **derive your path's behaviour from your own
 * call chain, never from membership in this set.** Note also that these
 * patterns are not unique to this file: a hand-synced copy lives in
 * `packages/web-ui/src/lib/utils/endpoint-disclosure.ts`, whose function of the
 * same name differs on empty input, so a copy is not automatically a mirror.
 *
 * One property worth stating because it is checkable: "private" here is
 * NARROWER than `isPrivateIP` (`network-guard.ts`). These patterns match
 * RFC1918 in dotted-quad form plus the three name suffixes below — nothing
 * else. Addresses `isPrivateIP` rejects but these do not vet (link-local,
 * CGNAT, IPv6, and others) fall through to the non-allowlisted branch of
 * whatever gate is asking. `localhost` / `127.0.0.1` / `0.0.0.0` are vetted by
 * `ALLOWLISTED_HOSTS` above, not by this set.
 */
const PRIVATE_LAN_PATTERNS: readonly RegExp[] = [
  // RFC1918 — IP-octet form only. The numeric-octet anchors prevent a public
  // DNS name like `10.example.com` from being mistaken for the 10.0.0.0/8
  // block. `\d{1,3}` is bounded by the dotted-quad terminator (`$`) so we
  // don't accept `10.0.0.0.evil.com` either.
  /^192\.168\.\d{1,3}\.\d{1,3}$/,
  /^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/,
  /^172\.(1[6-9]|2[0-9]|3[01])\.\d{1,3}\.\d{1,3}$/,
  /\.local$/,
  /\.lan$/,
  /\.intranet$/,
];

/**
 * Hostname patterns that vouch for a class of endpoints rather than a single
 * host: Azure OpenAI deployments plus the private-LAN set above.
 *
 * The azure entry is suffix-anchored (`$`) to defeat suffix-spoof attacks like
 * `evil.openai.azure.com.attacker.com`. Anchoring is not the same as safety
 * here — the namespace itself is open to registration, which is why
 * {@link isVettedEgressHost} declines to vouch for it.
 *
 * NOTE: there is deliberately NO `*.amazonaws.com` entry. It was added to vouch
 * for AWS Bedrock, but Bedrock was removed as a provider and the apex pattern
 * over-vouched — it silently allowlisted ANY self-hosted model behind a default
 * AWS hostname (`ec2-*.compute-*.amazonaws.com`, SageMaker), letting a BYOK
 * customer point the engine at an uncensored cloud model WITHOUT triggering the
 * controller-shift disclosure. Such endpoints now correctly fall through to the
 * disclosure gate like any other customer-configured endpoint.
 */
const ALLOWLISTED_PATTERNS: readonly RegExp[] = [
  /\.openai\.azure\.com$/,
  ...PRIVATE_LAN_PATTERNS,
];

/**
 * @internal — the membership behind the gates, as STRINGS, for the membership tests.
 *
 * What `isVettedEgressHost` vouches for is pinned positively, not by subtraction.
 * An earlier attempt asserted the declined set (`all` minus `privateLan`), which
 * does not move under the change that matters: adding a pattern to `privateLan` —
 * or a host to `exactHosts` — WIDENS what the credential attach accepts with no
 * acceptance on record. Measured: both widenings left 393 tests green.
 *
 * Strings, not the RegExp objects, and that is the whole point. Handing out the
 * objects gives an importer a mutable handle on internals the gates read every
 * call: `Object.freeze` is shallow, so the array was safe while its elements were
 * not, and `privateLan[3].test = () => true` flipped `isVettedEgressHost` false→
 * true for an attacker host from outside this module. A string cannot do that.
 *
 * These pin MEMBERSHIP only. The gate functions' own logic — protocol checks,
 * exact-match vs. suffix — is not visible here, and membership assertions stayed
 * green through four logic mutations that survived the entire 9778-test suite.
 * The test file carries behavioural cases for that; they cover those mutants,
 * not every mutant of their class.
 *
 * GETTERS, not fields: a snapshot taken at module load decouples from what the
 * gates actually read. `ALLOWLISTED_HOSTS.add(...)` after this declaration then
 * widens the gate while the pinned membership still reports the old contents —
 * verified, 532 tests green. Recomputing per read keeps the assertion pointed at
 * the live structures.
 */
export const GATE_MEMBERSHIP_FOR_TESTS = Object.freeze({
  get allPatterns(): readonly string[] { return ALLOWLISTED_PATTERNS.map(String); },
  get privateLan(): readonly string[] { return PRIVATE_LAN_PATTERNS.map(String); },
  get exactHosts(): readonly string[] { return [...ALLOWLISTED_HOSTS].sort(); },
});

/**
 * Does an api_profile pointed at `url` need a human acceptance before the engine
 * will hand it a stored credential?
 *
 * ONE question, asked in TWO places that must agree: `api_setup` decides here
 * whether to raise the controller-responsibility prompt and persist an ack, and
 * the credential attach in `http.ts` decides here whether an ack was required.
 * When they disagreed, the result was an unrecoverable dead end — `api_setup`
 * read `*.openai.azure.com` as vetted, so it never prompted AND deleted any ack
 * that existed, while the attach refused for want of exactly that ack and told
 * the user to "re-save and accept when prompted". No prompt was reachable.
 *
 * Narrower than {@link isAllowlistedEndpoint} by exactly one entry, and that one
 * is the point: `*.openai.azure.com` is a namespace ANY account can register, so
 * vouching for it silently lets a prompt-injected profile collect a vault
 * credential. It gets the disclosure prompt like any other third-party host.
 *
 * Private-LAN names stay vetted — an operator's own `.local` endpoint is not a
 * sub-processor. Note that `http_request` cannot actually reach one:
 * `assertHostPolicy` rejects private IPs and `fetchPinned` rejects hosts that
 * resolve to one. They are kept here for the save gate, which evaluates the URL
 * without fetching it, so an on-premise profile is not made to answer a
 * third-party disclosure prompt it has no business being asked.
 *
 * That last point is scoped to the tool-surface callers this function was
 * written for, whose fetching paths go through `assertHostPolicy` and
 * `fetchPinned` — and note that one caller here is the save gate itself, which
 * never fetches at all. None of it is a property of the pattern set; see the
 * note on `PRIVATE_LAN_PATTERNS`.
 */
export function isVettedEgressHost(url: string): boolean {
  return isGuardedBaselineHost(url) || isPrivateLanEndpoint(url);
}

/** True for a private-LAN / on-premise host — no third-party exposure. */
export function isPrivateLanEndpoint(url: string): boolean {
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    return PRIVATE_LAN_PATTERNS.some((p) => p.test(u.hostname));
  } catch {
    return false;
  }
}

/**
 * Returns true iff the given URL points at a vetted endpoint that lynox can
 * already cover under its existing DPA / sub-processor list, OR is a
 * private-LAN / localhost address with no third-party exposure.
 *
 * Returns false for any host outside the allowlist AND for malformed URLs
 * (so callers get a fail-closed default — non-URL inputs must trigger
 * disclosure / refusal at the call site, never silent-allow).
 *
 * Only http/https protocols are accepted; ftp/file/javascript URLs short-
 * circuit to false even if the host would otherwise match.
 */
export function isAllowlistedEndpoint(url: string): boolean {
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    if (ALLOWLISTED_HOSTS.has(u.hostname)) return true;
    return ALLOWLISTED_PATTERNS.some((p) => p.test(u.hostname));
  } catch {
    return false;
  }
}

/**
 * Stricter variant for the `guarded` network policy's full-control baseline:
 * matches ONLY the EXACT vetted provider hosts (`ALLOWLISTED_HOSTS`), NOT the
 * pattern set. `isAllowlistedEndpoint` additionally vouches for
 * `*.openai.azure.com` — an **attacker-registerable** Azure namespace (any
 * account can create `<label>.openai.azure.com`) — plus `.local`/`.lan`/
 * `.intranet` (arbitrary LAN names). That breadth is right for the BYOK/DPA
 * sub-processor gate it was built for, but WRONG for `guarded`, whose goal is
 * "no arbitrary off-baseline host on a full-control egress": an off-list host
 * must instead be reached via the operator floor (`network_allowed_hosts`) or a
 * human-accepted api_profile (`custom_endpoint_ack`), never a wildcard the
 * agent can register a match for. The RFC1918 IP patterns are moot here — the
 * caller's `isPrivateIP` early-out blocks them regardless.
 *
 * "Moot" is scoped to that caller, and the early-out is `assertHostPolicy`'s
 * (`network-guard.ts`), which runs for every policy — it is not something
 * `guarded` adds. This function has other callers, including ones that decide
 * about credentials rather than about egress, so the sentence above does not
 * generalise. See the note on `PRIVATE_LAN_PATTERNS`.
 */
/**
 * The host names `isGuardedBaselineHost` accepts, as a list: the shell's egress set under
 * `guarded`, and under `allow-all` once the call's batch started after foreign content
 * (src/shell-sidecar/egress.ts), is built from it, so both read the one Set.
 */
export function guardedBaselineHostList(): string[] {
  return [...ALLOWLISTED_HOSTS];
}

export function isGuardedBaselineHost(url: string): boolean {
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    return ALLOWLISTED_HOSTS.has(u.hostname);
  } catch {
    return false;
  }
}

/**
 * Persisted record that a user accepted controller-responsibility for the
 * non-allowlisted egress hosts a profile can drive a credentialed request to.
 *
 * The save-time gate (`api_setup` create/update) captures acceptance via an
 * out-of-band user confirmation (`promptUser`/`ask_user`) at save time, but that
 * acceptance is otherwise transient. A profile can re-enter the store WITHOUT
 * passing that gate — `ApiStore.loadFromDirectory` at boot, or a JSON written
 * into the apis dir — at which point nothing distinguishes "user accepted this
 * endpoint" from "this endpoint was never accepted". Persisting acceptance onto
 * the profile lets the runtime egress paths (`fetch_token`, `http_request`
 * OAuth2 attach) refuse fail-closed on an un-accepted profile without
 * re-prompting a legit user.
 *
 * `hosts` is bound to the SPECIFIC accepted hostnames (not a blanket boolean),
 * so swapping a profile's `token_url`/`base_url` to a DIFFERENT non-allowlisted
 * host after acceptance does not inherit the old ack — the swap re-gates.
 *
 * Trust boundary: the ack is trusted as loaded from storage. It closes the
 * un-accepted-profile re-entry case; it does NOT defend against an adversary who
 * can already WRITE the profile store — such a writer could forge a matching ack.
 * That write boundary is the filesystem / engine.db: workspace isolation keeps
 * the agent out of the apis dir, and self-hosted single-user mode relies on OS
 * permissions.
 * (Since S4b, api profiles live in engine.db `connections` — a migration-
 * whitelisted DB — so the ack rides a self→managed migration. On a MANAGED
 * destination the importer STRIPS it (`MigrationImporter.restore` →
 * `ApiStore.regateMigratedApiConnections`), forcing the managed account to
 * re-disclose any custom endpoint before reuse; a self-hosted import keeps it
 * (same data owner). A managed destination therefore never inherits an
 * un-disclosed acceptance.)
 */
export interface CustomEndpointAck {
  /** Always `true` when present; absence means "no acceptance recorded". */
  accepted: true;
  /** Non-allowlisted hostnames the user accepted controller-responsibility for. */
  hosts: string[];
  /**
   * Hosts the user accepted being SENT TO, in their own browser, to authorize.
   *
   * A second field rather than a second use of {@link hosts}, because they
   * record two different acts and {@link hosts} records the wrong one for this
   * question. Accepting a sub-processor is a statement about where DATA goes;
   * it says nothing about whether the person in front of the browser agreed to
   * be handed to that site and asked for their provider password. While one
   * list answered both, an acceptance earned by a `base_url` authorised a
   * redirect the moment the two hostnames coincided — and the text the human
   * read never mentioned a redirect at all.
   *
   * Stamped ONLY from the derived authorize URL of a preset profile, and only
   * when the prompt that names that act was answered. Absent on every profile
   * saved before the redirect flow existed, which is the correct default: those
   * people were never asked.
   */
  redirect_hosts?: string[] | undefined;
  /** ISO-8601 timestamp of acceptance. */
  accepted_at: string;
  /**
   * Set when the acceptance was given in a tool batch that was not the owner's clean one
   * (`ownersCleanBatch`): the conversation it was given in, or `''` for none. For a read after
   * foreign content the acceptance then counts in that conversation only (`ApiStore.readKnownHosts`).
   * Written by the engine with the acceptance, never taken from the input. Absent on an acceptance
   * from a clean batch, which counts through the profile's clean stamp (`owner_clean_host`), and
   * on every acceptance from before this field, which for such a read counts nowhere until the
   * connection is saved again.
   */
  after_foreign_thread?: string | undefined;
}

/**
 * True iff `ack` records acceptance covering the host of `url`. Fail-closed:
 * a missing/incomplete ack, a host not in the accepted set, or a malformed URL
 * all return false. Callers gate a credentialed egress on
 * `isAllowlistedEndpoint(url) || isEndpointAcked(ack, url)`.
 *
 * Structural in its input (takes the ack object, not the whole ApiProfile) so
 * this module stays free of an `api-store` import — no dependency cycle.
 */
export function isEndpointAcked(ack: CustomEndpointAck | undefined, url: string): boolean {
  return ackCovers(ack, url, (a) => a.hosts);
}

/**
 * True iff the user accepted being sent to the host of `url` in their browser.
 *
 * Deliberately NOT `isEndpointAcked` with a different list passed in, and
 * deliberately not a parameter on it: the two questions are asked by different
 * code for different reasons, and a shared function with a flag is how they
 * drift back together. Same fail-closed rules — no ack, no list, a list that is
 * not one, a wrong host or an unparseable URL all answer false.
 */
export function isRedirectAcked(ack: CustomEndpointAck | undefined, url: string): boolean {
  return ackCovers(ack, url, (a) => a.redirect_hosts);
}

function ackCovers(
  ack: CustomEndpointAck | undefined,
  url: string,
  // `unknown`, because what comes back is whatever was on disk. A signature
  // promising `readonly string[]` here would make every caller look safe and
  // move the lie one line up.
  pick: (ack: CustomEndpointAck) => unknown,
): boolean {
  if (!ack || ack.accepted !== true) return false;
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    return false;
  }
  // `Array.isArray`, not `?? []`. A profile enters the store as
  // `JSON.parse(…) as ApiProfile` with no schema behind it — from the apis
  // directory, from engine.db, from a hand-edited migration — so the literal
  // type here promises nothing about what is actually in the field. The two
  // ways it goes wrong point in opposite directions and both are bad: a STRING
  // makes this a SUBSTRING test, so an ack naming `shop.example.com` would
  // answer yes for `p.example.com`; a number has no `.includes` at all and the
  // TypeError leaves the caller with neither an allow nor a refusal. The same
  // package already guards exactly this shape for the same reason
  // (`api-store.ts`, `getAcceptedEgressHosts`).
  const list: unknown = pick(ack);
  return Array.isArray(list) && list.includes(host);
}

/**
 * Build the disclosure text shown to the user / agent when a non-allowlisted
 * endpoint is configured. Single source of truth — Settings UI, `api_setup`
 * tool, and engine boot all read the same wording so the customer sees a
 * consistent claim about what they're accepting.
 *
 * Falls back to a malformed-URL error message when the input doesn't parse.
 */
export function describeDisclosure(url: string): string {
  try {
    const u = new URL(url);
    return `Custom endpoint outside lynox's listed sub-processors: ${u.hostname}. By saving this configuration, you accept controller responsibility for the data-processing relationship with ${u.hostname}. lynox's DPA does not cover third-party endpoints you configure. See Terms — Customer-Configured Endpoints.`;
  } catch {
    return `Custom endpoint URL is malformed: ${url}`;
  }
}

/**
 * Outcome of evaluating a configured `api_base_url` at engine boot.
 *
 *   - 'allowlisted'        — vetted endpoint, boot proceeds silently
 *   - 'accepted'           — non-allowlisted but operator set
 *                            LYNOX_CUSTOM_ENDPOINT_ACCEPTED=true, boot proceeds
 *                            with a stderr WARNING
 *   - 'refuse'             — non-allowlisted and no acceptance flag, boot
 *                            must abort with a clear stderr error
 *   - 'skip'               — no `api_base_url` set, no action needed
 */
export type EndpointBootDecision = 'allowlisted' | 'accepted' | 'refuse' | 'skip';

/**
 * Pure decision function for the engine-boot allowlist gate. Split out from
 * the side-effectful caller so it can be unit-tested without spinning up an
 * Engine and intercepting stderr/process.exit.
 */
export function evaluateEndpointBootGate(
  baseUrl: string | null | undefined,
  acceptedFlag: string | undefined,
): EndpointBootDecision {
  if (!baseUrl || baseUrl.trim().length === 0) return 'skip';
  if (isAllowlistedEndpoint(baseUrl)) return 'allowlisted';
  if (acceptedFlag === 'true') return 'accepted';
  return 'refuse';
}

/**
 * Build the stderr refusal text emitted when the boot gate fires `refuse`.
 * Public so unit tests can pin the exact wording (the message is also the
 * audit-log evidence on engine startup failure).
 */
export function buildBootRefusalMessage(baseUrl: string): string {
  let host = baseUrl;
  try { host = new URL(baseUrl).hostname; } catch { /* keep raw value */ }
  return `[lynox] Refusing to boot: custom endpoint ${host} is not on lynox's vetted sub-processor list. Set LYNOX_CUSTOM_ENDPOINT_ACCEPTED=true to proceed and accept controller-responsibility for this endpoint. See Terms — Customer-Configured Endpoints.`;
}

/**
 * Build the stderr WARNING text emitted on `accepted` — visible audit-trail
 * for operators who opted in via the env flag.
 */
export function buildBootAcceptedWarning(baseUrl: string): string {
  let host = baseUrl;
  try { host = new URL(baseUrl).hostname; } catch { /* keep raw */ }
  return `[lynox] WARNING: custom endpoint ${host} accepted via LYNOX_CUSTOM_ENDPOINT_ACCEPTED=true. ${describeDisclosure(baseUrl)}`;
}
