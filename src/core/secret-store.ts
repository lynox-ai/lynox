import { domainToASCII, domainToUnicode } from 'node:url';
import { LinearJwtRegExp, JWT_SHAPE, JWT_EGRESS_WIDE, withFlags } from './jwt-scan.js';
import type { SecretScope, SecretStoreLike, LynoxUserConfig } from '../types/index.js';
import { channels } from './observability.js';
import type { SecretVault } from './secret-vault.js';
import { PROVIDER_KEY_SLOTS, configApiKeyIsAnthropicKey } from './llm/provider-keys.js';
import { LLM_CATALOG } from './llm/catalog.js';
import { ANTHROPIC_KEY_PREFIX, ANTHROPIC_KEY_BODY } from './llm/anthropic-key-shape.js';
import { isPresetClientSecretName } from './oauth-presets.js';
import { ENV_REGISTRY } from '../contract/env-registry.js';

export const SECRET_REF_PATTERN = /\bsecret:([A-Z_][A-Z0-9_]*)\b/g;

/**
 * Infrastructure / engine-internal secret names that the agent must NOT see
 * or resolve. These are channel/engine credentials (mail-account blobs, OAuth
 * tokens, SMTP and IMAP, engine-internal LYNOX_ and MANAGED_) — managed by the
 * platform and the dedicated integration UIs, never authored or referenced by
 * the agent. Single source of truth: the same set the secrets-write API uses
 * to reject non-admin writes (`isAdminOnlySecret` in http-api).
 *
 * Why agent-invisible: a vault-backed secret is auto-consented (see
 * `_loadFromVault`), so without this gate `secret:MAIL_ACCOUNT_<id>` in a tool
 * input expands to the full `{user,pass}` credential and is sent to whatever
 * host the tool targets — a credential-exfil handle reachable via prompt
 * injection. These names are excluded from the session briefing AND left
 * unresolved in tool inputs. They remain in `maskSecrets` so a value that
 * does surface is still redacted.
 */
export const INFRA_SECRET_PATTERNS: ReadonlyArray<RegExp> = [
  /^LYNOX_/,
  /^MANAGED_/,
  /^MAIL_ACCOUNT_/,
  /^GOOGLE_OAUTH_/,
  // The Microsoft grant (`microsoft/vault-keys.ts`): an access token and the
  // control plane's sealed handle. Same class as the Google grant above.
  /^MICROSOFT_OAUTH_/,
  // GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET are the OAuth *app* credentials. They
  // are resolved engine-internally — never an agent tool-input ref, which is what
  // keeps them on this list. Operators supply them per deployment.
  //
  // The original note here read "OAuth hijacking if a tenant could repoint them".
  // That threat is per-INSTANCE, and each tenant runs its own container and its own
  // vault: repointing changes which Google app THAT tenant's engine authenticates
  // as, against THAT tenant's own data. It is what BYO means, and it is a supported
  // state since 2026-08-23. So the customer-facing write path carves this prefix out
  // (http-api.ts CUSTOMER_WRITABLE_INFRA_PATTERNS) while the agent-prompt path does
  // not — the agent must never be able to raise a credential dialog for it.
  /^GOOGLE_CLIENT_/,
  /^SMTP_/,
  /^IMAP_/,
  // A calendar feed URL whose SECRECY is the credential (Google/Outlook/Apple "secret
  // address"). Same class as the mail credentials above: the engine resolves it inside
  // `calendar_read`, and the model has no reason to hold it. Keeping it agent-invisible
  // means a prompt-injected turn cannot put `secret:CALENDAR_FEED_…` into an outbound
  // request body — the URL alone grants read access to someone's whole calendar, and it
  // matches none of the vendor-prefixed shapes the egress body scan looks for.
  /^CALENDAR_FEED_/,
  // The Brave Search API key: read by the search boot only (engine-init.ts syncs it to env).
  // The model has no use for it, and `api_setup` must not overwrite it. The owner writes it in
  // settings (http-api.ts CUSTOMER_WRITABLE_INFRA_PATTERNS).
  /^BRAVE_SEARCH_API_KEY$/,
];

/** True if writing `name` would clobber a credential the tenant cannot recover — either an
 *  infrastructure secret or a vault slot holding their own LLM provider key. For WRITE gates;
 *  read visibility is still {@link isInfraSecret}'s question.
 *
 *  The provider slots are deliberately NOT in {@link INFRA_SECRET_PATTERNS}: they are
 *  agent-VISIBLE by design — the setup wizard writes them and the engine resolves them. What
 *  they must never be is agent-OVERWRITABLE: `api_setup fetch_token` picks its own output
 *  name, and writing an OAuth token over a provider key destroys the tenant's access to their
 *  own provider. There is no second copy — the wizard stored it once.
 *
 *  The slot set is the one derived from the model catalog (`llm/provider-keys.ts`), not a list
 *  kept here: a catalog preset that adds a slot is protected without an edit in this file. */
export function isProtectedSecretWrite(name: string): boolean {
  return isInfraSecret(name) || PROVIDER_KEY_SLOTS.has(name);
}

/** True if `name` is an infrastructure/engine-internal secret (agent-invisible). */
export function isInfraSecret(name: string): boolean {
  return INFRA_SECRET_PATTERNS.some(p => p.test(name));
}

/**
 * Every `secret:NAME` name written in `input`, in order, deduplicated.
 *
 * A pure text scan: it reads no value and needs no store, which is what lets
 * `secret-scope.ts` derive a spawn's default scope from the spawn order alone.
 */
export function extractSecretRefNames(input: unknown): string[] {
  const text = JSON.stringify(input);
  const names: string[] = [];
  const pattern = new RegExp(SECRET_REF_PATTERN.source, 'g');
  let match;
  while ((match = pattern.exec(text)) !== null) {
    if (!names.includes(match[1]!)) names.push(match[1]!);
  }
  return names;
}

/**
 * Resolve every `secret:NAME` reference in `input` through `resolve`.
 *
 * Extracted from {@link SecretStore.resolveSecretRefs} so a SCOPED view of a
 * store (see `secret-scope.ts`) can reuse this exact walk with a narrower
 * resolver instead of re-implementing it. A second implementation would be the
 * bypass: `resolveSecretRefs` is the path tool input actually travels, so a
 * scoped store that delegated this one method to the unscoped inner store
 * would hand the child every secret while every other method looked correct.
 *
 * `resolve` returning null leaves the literal `secret:NAME` in place — which is
 * what makes an out-of-scope reference visible to `findUnresolvedSecretRefs`
 * and thus to the fail-loud pre-tool gate, rather than silently empty.
 */
export function resolveSecretRefsWith(
  input: unknown,
  resolve: (name: string) => string | null,
): unknown {
  const text = JSON.stringify(input);
  const pattern = new RegExp(SECRET_REF_PATTERN.source, 'g');
  const resolved = text.replace(pattern, (_match, name: string) => {
    // Infrastructure secrets are never resolved into agent tool input — leave
    // the literal `secret:NAME` so the credential cannot be exfiltrated to an
    // external host (the value stays in the vault / credStore path only).
    if (isInfraSecret(name)) return `secret:${name}`;
    const value = resolve(name);
    // Escape for JSON string context
    return value !== null ? value.replace(/["\\\n\r\t]/g, c => {
      if (c === '"') return '\\"';
      if (c === '\\') return '\\\\';
      if (c === '\n') return '\\n';
      if (c === '\r') return '\\r';
      if (c === '\t') return '\\t';
      return c;
    }) : `secret:${name}`;
  });
  try {
    return JSON.parse(resolved) as unknown;
  } catch {
    return input;
  }
}

/**
 * The known shapes of a credential, kept in one place. The detect/mask helpers
 * below and the http tool's outbound scan read this list rather than keeping
 * their own copies: copies drift, and a copy that lags misses the newest key
 * format.
 *
 * - `vendor`: a provider's prefixed key format.
 * - `key-block` / `jwt`: structural credentials with an unmistakable shape.
 * - `contextual`: a credential recognisable only by what surrounds it (URL
 *   userinfo, a `Bearer` header) — ordinary in some places, a leak in others.
 * - `egress-wide`: a wider spelling of a vendor or JWT form that the outbound
 *   scan has always used. Kept for that scan only — narrowing it would let
 *   through something it refuses today, and the detect/mask helpers keep their
 *   word-bounded forms because the wide ones fire inside ordinary words.
 * - `generic`: any long token. Last on purpose: callers drop it for short text.
 */
export type SecretShapeKind = 'vendor' | 'key-block' | 'jwt' | 'contextual' | 'egress-wide' | 'generic';
export interface SecretShape {
  readonly label: string;
  readonly kind: SecretShapeKind;
  readonly pattern: RegExp;
}

/**
 * Where a `vendor` shape may start. `\b` alone missed a key glued to an identifier —
 * `LYNOX_sk-ant-…` came back whole from an API error (2026-10-06) — because `\b` counts `_`
 * as part of a word. Dropping the bound would match inside ordinary words (`task-…` for the
 * `sk-` rule, `has_github_pat_configured` after a `_`).
 *
 * So a shape starts where `\b` let it start, OR right after `_`, a JSON escape (`\n`,
 * `\u003e`) or a URL escape (`%3D`) — and then only if the first letters-and-digits run of
 * its body holds a digit, which a name like `use_ghp_token_for_auth` does not. The end
 * stays `\b`.
 * JWTs are not built this way; they keep `\b`.
 */
export const CREDENTIAL_GLUE = String.raw`(?<=_|\\[a-z]|\\u[0-9A-Fa-f]{4}|%[0-9A-Fa-f]{2})`;
export function credentialShape(prefix: string, body: string, flags?: string, end = String.raw`\b`): RegExp {
  return new RegExp(
    String.raw`(?:(?<![A-Za-z0-9_])` + prefix + '|' + CREDENTIAL_GLUE + prefix + String.raw`(?=[A-Za-z0-9]{0,128}[0-9]))` + body + end,
    flags,
  );
}

export const SECRET_SHAPES: ReadonlyArray<SecretShape> = [
  // Anthropic
  { label: 'Anthropic API key', kind: 'vendor', pattern: credentialShape(ANTHROPIC_KEY_PREFIX, ANTHROPIC_KEY_BODY) },
  // OpenAI. Two rules on purpose: the plain `sk-` form is alnum-only, but the
  // prefixed forms (`sk-proj-`, `sk-svcacct-`) carry `-` and `_` INSIDE the
  // token, so the alnum rule stops at the first dash and matches four
  // characters. Measured 2026-08-24: a real `sk-proj-…` key passed the masker
  // untouched while the test fixture (`sk-ant-` + 40×A) was caught — the fixture
  // was the reason it looked covered.
  { label: 'OpenAI API key', kind: 'vendor', pattern: credentialShape(String.raw`sk-(?:proj|svcacct|admin)-`, String.raw`[A-Za-z0-9_-]{20,}`) },
  { label: 'OpenAI-style API key', kind: 'vendor', pattern: credentialShape(String.raw`sk-`, String.raw`[A-Za-z0-9]{20,}`) },
  // A credential embedded in a URL's userinfo (`scheme://user:pass@host`).
  // Narrow by construction — it needs the `:`…`@` shape — so it does not touch
  // ordinary URLs, and it catches the database and basic-auth strings that
  // routinely end up in connection errors.
  // Two deliberate departures from the obvious form, both measured.
  //
  // `{0,32}` instead of `*`: unbounded, this rule is quadratic in a long dotted
  // run — 40 KB cost ~500 ms of blocked event loop, and a regex cannot be
  // interrupted.
  //
  // NO leading `\b[a-z]` anchor: the quantifier does not govern the SCHEME, it
  // governs everything since the last word boundary. Anchored, a bound of 32
  // silently stops matching as soon as 34+ alphanumerics are glued in front of
  // the URL — and text immediately before an error's URL is exactly what a
  // caller can control. Without the anchor the same bound keeps the match
  // (verified: 40 and 200 characters of glued prefix both match) while ordinary
  // URLs still do not (`https://api.example.com/…`, `host:8443/…`,
  // `redis://cache:6379/0` — none has the `user:pass@` shape this needs).
  { label: 'credential in URL', kind: 'contextual', pattern: /[a-z0-9+.-]{0,32}:\/\/[^\s:@/]+:[^\s:@/]+@/i },
  // Stripe
  { label: 'Stripe API key', kind: 'vendor', pattern: credentialShape(String.raw`[sr]k_(live|test)_`, String.raw`[A-Za-z0-9]{10,}`) },
  // GitHub (ghu_ added 2026-05-18 — user installation tokens missed previously)
  { label: 'GitHub token', kind: 'vendor', pattern: credentialShape(String.raw`(ghp|gho|ghs|ghr|ghu|github_pat)_`, String.raw`[A-Za-z0-9_]{10,}`) },
  // AWS
  { label: 'AWS access key', kind: 'vendor', pattern: credentialShape(String.raw`AKIA`, String.raw`[A-Z0-9]{16}`) },
  // Google
  { label: 'Google API key', kind: 'vendor', pattern: credentialShape(String.raw`AIza`, String.raw`[A-Za-z0-9_-]{35}`) },
  // Slack (xoxo + xoxr added — webhook + refresh-token prefixes)
  { label: 'Slack token', kind: 'vendor', pattern: credentialShape(String.raw`xox[bpoasr]-`, String.raw`[A-Za-z0-9-]{10,}`) },
  // Shopify (admin / app-secret / partner / custom — added 2026-05-18 after
  // a Shopify integration flow leaked the prefix into the agent transcript;
  // refresh token `shprt_` added 2026-10-27). Shopify documents these values
  // as opaque, so the body takes letters and digits, not hex only. A token
  // with no prefix (Shopify's own examples show one) has no shape to match:
  // a bare 32-hex value is what an ETag or a content hash looks like too.
  { label: 'Shopify token', kind: 'vendor', pattern: credentialShape(String.raw`shp(at|ss|pa|ca|rt)_`, String.raw`[A-Za-z0-9]{20,}`) },
  // JWT (three base64-url segments) — catches OAuth ID tokens etc. Matched in linear time,
  // see `jwt-scan.ts`; the regex it equals is `JWT_SHAPE.regex`.
  { label: 'JWT token', kind: 'jwt', pattern: new LinearJwtRegExp(JWT_SHAPE) },
  // Google OAuth access token
  { label: 'Google OAuth token', kind: 'vendor', pattern: credentialShape(String.raw`ya29\.`, String.raw`[A-Za-z0-9_-]{20,}`) },
  // Private key blocks (PEM / OpenSSH) — any key type, not only RSA.
  { label: 'private key', kind: 'key-block', pattern: /-----BEGIN\s+(?:(?:RSA|EC|DSA|OPENSSH|ENCRYPTED)\s+)?PRIVATE\s+KEY-----/ },
  // The outbound scan's own wider forms: not word-bounded, and a JWT whose
  // payload segment need not start with `eyJ`. See `egress-wide` above.
  { label: 'Anthropic API key', kind: 'egress-wide', pattern: /sk-ant-[a-zA-Z0-9_-]{20,}/ },
  { label: 'OpenAI-style API key', kind: 'egress-wide', pattern: /sk-[a-zA-Z0-9]{20,}/ },
  { label: 'GitHub token', kind: 'egress-wide', pattern: /gh[po]_[a-zA-Z0-9]{36,}/ },
  { label: 'JWT token', kind: 'egress-wide', pattern: new LinearJwtRegExp(JWT_EGRESS_WIDE) },
  // Generic Bearer tokens (long base64-ish)
  { label: 'bearer token', kind: 'contextual', pattern: /\bBearer\s+[A-Za-z0-9_\-.]{20,}\b/ },
  // Generic long hex/base64 secrets (40+ chars, likely tokens)
  { label: 'long token', kind: 'generic', pattern: /\b[A-Za-z0-9_-]{40,}\b/ },
];

/**
 * Common secret patterns — regex-based detection for accidental secret leaks.
 * Used by ask_user guard and chat input warning.
 */
const SECRET_PATTERNS: RegExp[] = SECRET_SHAPES.filter((s) => s.kind !== 'egress-wide').map((s) => s.pattern);

/**
 * The global forms the two maskers below scan with, built once. A mask is called per text, and a
 * large export masks tens of thousands of texts: building each pattern again on every call cost
 * about a third of a call. `replace` and `matchAll` do not keep state on a global pattern between
 * calls (`replace` starts at 0, `matchAll` scans a copy), so one instance serves every call.
 * Each keeps its shape's own flags and adds `g`, so both maskers read a shape the way the
 * shape list wrote it (a case-insensitive shape stays case-insensitive).
 */
const SECRET_PATTERNS_SCAN: readonly RegExp[] = SECRET_PATTERNS.map((p) => withFlags(p, p.flags.includes('g') ? p.flags : `${p.flags}g`));

/** Shortest text {@link matchesSecretPattern} reads with the generic long-token shape as well. */
export const GENERIC_SHAPE_MIN_TEXT = 100;

/**
 * Check if text likely contains a secret based on common key patterns.
 * Returns the first match or null.
 */
export function matchesSecretPattern(text: string): string | null {
  // Skip the generic long-string pattern (last one) for short texts to reduce false positives
  const patterns = text.length < GENERIC_SHAPE_MIN_TEXT ? SECRET_PATTERNS.slice(0, -1) : SECRET_PATTERNS;
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (match) return match[0];
  }
  return null;
}

/**
 * Like {@link matchesSecretPattern} but ALWAYS applies the generic 40+ char token
 * catcher, even for short text. `matchesSecretPattern` skips that catcher under 100
 * chars to avoid false positives in ordinary prose — a fine trade-off when scanning
 * free text, but wrong when the field should hold NO credential at all (an onboarding
 * business-fact answer). There a bare 40-99 char token is far more likely a pasted
 * credential than a company/role/goal, so bias toward rejection. Does NOT close the
 * sub-40-char class (short app-passwords, TOTP seeds): treat this as a filter that
 * raises the cost of a mistake, never as a guarantee that a field holds no credential.
 */
export function matchesSecretPatternStrict(text: string): string | null {
  for (const pattern of SECRET_PATTERNS) {
    const match = pattern.exec(text);
    if (match) return match[0];
  }
  return null;
}

/**
 * Mask text that matches common secret patterns, and the engine's own env secrets by value.
 * Replaces detected secrets with their mask (`maskMatch`: `***<last4>`, or `***` for a short match or a credential in a URL).
 *
 * The env values come first, exactly: a credential without a known shape (the vault key, an
 * operator's secret) has no pattern, and every sink that scrubs by pattern alone (debug bundle,
 * error reports, client errors) would otherwise carry it on. Without env secrets set, this is the
 * pattern pass alone.
 */
export function maskSecretPatterns(text: string, opts?: { includeGeneric?: boolean }): string {
  let result = maskValuesIn(text, engineEnvSecretValues());
  // The generic 40+ char catcher is skipped by default to avoid over-masking
  // ordinary prose. Callers that are scrubbing a machine-read sink rather than
  // something a person reads (error reports) pass `includeGeneric` — there,
  // masking a long opaque token that turns out to be a hash costs a little
  // diagnostic detail, while missing one that is a credential costs the
  // credential.
  const patterns = opts?.includeGeneric === true ? SECRET_PATTERNS_SCAN : SECRET_PATTERNS_SCAN.slice(0, -1);
  for (const globalPattern of patterns) {
    result = result.replace(globalPattern, (match) => maskMatch(match));
  }
  return result;
}

/**
 * The shapes that are a credential wherever they appear, read the way the web UI's chat input
 * check reads them: without the trailing word boundary, so a key followed directly by a word
 * character is still found.
 */
const INPUT_SHAPES: ReadonlyArray<{ readonly label: string; readonly pattern: RegExp }> = SECRET_SHAPES
  .filter((s) => s.kind === 'vendor' || s.kind === 'jwt')
  .map((s) => ({
    label: s.label,
    pattern: s.pattern instanceof LinearJwtRegExp
      ? new LinearJwtRegExp({
        ...s.pattern.spec,
        regex: new RegExp(s.pattern.spec.regex.source.replace(/\\b$/, ''), s.pattern.spec.regex.flags),
        s3: s.pattern.spec.s3 === null ? null : { ...s.pattern.spec.s3, wordEnd: false },
      }, 'g')
      : new RegExp(s.pattern.source.replace(/\\b$/, ''), 'g'),
  }));
/** A private key from its BEGIN line to its END line, or to the end of the text when the END line is missing. */
const KEY_BLOCK = /-----BEGIN\s+(?:(?:RSA|EC|DSA|OPENSSH|ENCRYPTED)\s+)?PRIVATE\s+KEY-----[\s\S]*?(?:-----END\s+(?:(?:RSA|EC|DSA|OPENSSH|ENCRYPTED)\s+)?PRIVATE\s+KEY-----|$)/g;

/**
 * Remove credential-shaped values from a message a person typed, before anything stores or
 * sends it. Same masking as `maskSecretPatterns` (`maskMatch`); a private key goes as a whole
 * block, not just its header. Returns the labels of what was removed, each once.
 */
export function maskCredentialInput(text: string): { text: string; labels: string[] } {
  const labels: string[] = [];
  const note = (label: string): void => { if (!labels.includes(label)) labels.push(label); };
  let result = text.replace(KEY_BLOCK, () => { note('private key'); return '***'; });
  for (const shape of INPUT_SHAPES) {
    result = result.replace(shape.pattern, (match) => {
      note(shape.label);
      return maskMatch(match);
    });
  }
  return { text: result, labels };
}

/**
 * A typed chat message with its credentials masked (`maskCredentialInput`), and a note to the
 * model appended when any were, so it collects them through `ask_secret` instead.
 */
export function withoutTypedCredentials(text: string): string {
  const { text: masked, labels } = maskCredentialInput(text);
  if (labels.length === 0) return text;
  return `${masked}\n\n[lynox: removed from this message before it was saved or sent on: ${labels.join(', ')}. ` +
    'If the user meant to give you a credential, collect it with ask_secret; do not ask for it in chat again.]';
}

/**
 * What a mandate's helper is told when a message or an answer they typed reads as carrying a key
 * (`mandateCredentialInput`). Fixed: it names no part of what they typed, and nothing of it is
 * kept. The web UI shows its own wording by the code `mandate_key_input` (`chat.mandate_key_input`,
 * or `…_returned` when it put the text back into the message field); this is its English
 * variant without the text put back, for any other client.
 */
// One literal, not joined: the web UI's wording test finds it verbatim in this file (ux U-150).
export const MANDATE_KEY_INPUT_REFUSAL = 'Your input was not sent because it contains something that looks like a key, token or password. lynox does not take any in this chat. Only the owner of this instance stores keys, in a chat of their own; ask the owner to store it there. If it was not a key, send your input again without the part that looks like one.';

/** Thrown where a mandate's typed answer reads as carrying a key; nothing of it was stored. */
export class MandateKeyInputError extends Error {
  constructor() { super(MANDATE_KEY_INPUT_REFUSAL); this.name = 'MandateKeyInputError'; }
}

/** The shapes that mark a credential by their context (a bearer header, user:pass in a URL). */
const CONTEXT_SHAPES: ReadonlyArray<{ readonly label: string; readonly pattern: RegExp }> = SECRET_SHAPES
  .filter((s) => s.kind === 'contextual')
  .map((s) => ({ label: s.label, pattern: s.pattern as RegExp }));

/**
 * The label of the first of `shapes` found in `text`. A shape that cannot match without `://` is
 * skipped when the text holds none: unanchored, the credential-in-URL rule looks back up to 32
 * characters from every position, which cost most of a second on a few megabytes of base64 — a
 * text that has no `://` at all, so the skip changes no answer.
 */
function firstShapeIn(text: string, shapes: ReadonlyArray<{ readonly label: string; readonly pattern: RegExp }>): string | null {
  const hasScheme = text.includes('://');
  for (const { label, pattern } of shapes) {
    if (!hasScheme && pattern.source.includes(':\\/\\/')) continue;
    if (pattern.test(text)) return label;
  }
  return null;
}

/** A private key's BEGIN line, as `SECRET_SHAPES` reads it (no global flag, so `test` keeps no state). */
const KEY_BLOCK_HEAD = /-----BEGIN\s+(?:(?:RSA|EC|DSA|OPENSSH|ENCRYPTED)\s+)?PRIVATE\s+KEY-----/;

/** A word a person writes before a credential's value, German or English. */
const CREDENTIAL_CUE = /(?<![\p{L}\p{N}])(?:api[-_ ]?key|access[-_ ]?key|client[-_ ]?secret|secret|token|key|schlüssel|passwor[dt]|kennwort|zugangsdaten|credentials?)(?![\p{L}\p{N}])/giu;
const PASSWORD_CUE = /^(?:passwor[dt]|kennwort)$/i;
const PASSWORD_LINK = /^(?:ist|lautet|heisst|heißt|is|=)$/i;
/** How many words after a cue are read: on the cue's own line, or on the next line when a colon
 *  or an equals sign ends the cue's line ("Der Key:\n<key>"). */
const CUE_WINDOW = 4;

/**
 * Keys a helper of a small business is likely to paste whose form the run route's mask does not
 * know, each with a prefix or a fixed layout that ordinary text does not have.
 */
const MANDATE_EXTRA_SHAPES: ReadonlyArray<{ readonly label: string; readonly pattern: RegExp }> = [
  { label: 'HubSpot private app token', pattern: /(?<![\w-])pat-(?:na|eu|ap)\d-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![\w-])/i },
  { label: 'WooCommerce key', pattern: /(?<!\w)c[ks]_[0-9a-f]{40}(?!\w)/ },
  { label: 'Mailchimp API key', pattern: /(?<![\w.-])[0-9a-f]{32}-us\d{1,2}(?![\w.-])/ },
  { label: 'SendGrid API key', pattern: /(?<![\w.])SG\.[\w-]{20,24}\.[\w-]{40,46}(?![\w-])/ },
  { label: 'Twilio API key', pattern: /(?<!\w)SK[0-9a-f]{32}(?!\w)/ },
];

/** A Stripe object's id (payment, customer, charge …), which is no secret: never a key on its own.
 *  The whole word in Stripe's form, so a vendor's key with a short prefix of its own is not let through. */
const NON_SECRET_ID = /^(?:pi|pm|cus|ch|prod|price|sub|evt|acct|txn|seti)_[A-Za-z0-9]{14,30}$/;

function entropyBits(s: string): number {
  const freq = new Map<string, number>();
  for (const ch of s) freq.set(ch, (freq.get(ch) ?? 0) + 1);
  let bits = 0;
  for (const n of freq.values()) { const p = n / s.length; bits -= p * Math.log2(p); }
  return bits;
}

function charClasses(s: string): number {
  return [/[A-Z]/, /[a-z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((r) => r.test(s)).length;
}

/**
 * How often neighbouring characters change class (upper, lower, digit), per character. A random
 * key changes class at about every second character; a word joined with a number or a camel-case
 * name (`Rechnung2024November05Final`, `meinshop2024Zuerich`) at a quarter or fewer.
 */
function classChangeRate(run: string): number {
  const cls = (c: string): number => (/[A-Z]/.test(c) ? 0 : /[a-z]/.test(c) ? 1 : 2);
  let changes = 0;
  for (let i = 1; i < run.length; i++) if (cls(run[i]!) !== cls(run[i - 1]!)) changes++;
  return run.length > 1 ? changes / (run.length - 1) : 0;
}

/** A vault or env name (`SHOPIFY_ADMIN_TOKEN`), a link or an address names a credential; it is not one. */
function isNameOrLink(tok: string): boolean {
  return /^[A-Z0-9_]+$/.test(tok) || /:\/\//.test(tok) || /^(?:secret|env):/i.test(tok);
}

/** Every character a hex digit, in lower case: a key drawn from sixteen symbols. */
const HEX_ONLY = /^[0-9a-f]+$/;

/**
 * How spread a key's characters must be. A key drawn from sixteen symbols spreads less than one
 * drawn from letters and digits: at 3.3 bits, 1.8 % of random 32-character hex keys fell short.
 */
const KEY_SPREAD_BITS = 3.3;
const HEX_KEY_SPREAD_BITS = 2.5;

/** How often two capitals stand side by side: a random key's letters do so at one pair in four,
 *  a camel-case name (`vaultKeyForAccount`) only at an acronym. */
function capitalPairs(tok: string): number {
  return (tok.match(/(?=[A-Z]{2})/g) ?? []).length;
}

/**
 * Long enough, spread: a key's value. Letters and digits; or letters alone, changing case as
 * often as a random key and with capitals side by side at least twice, since one key in sixty of
 * 24 random letters and digits holds no digit. Most camel-case names have their capitals apart;
 * one with capitals side by side twice (three in a row, as AIM in `getOpenAIModelMap`, or two
 * acronyms apart) reads as a key.
 */
function keyShaped(tok: string): boolean {
  if (isNameOrLink(tok) || tok.length < 16) return false;
  if (/[A-Za-z]/.test(tok) && /[0-9]/.test(tok)) {
    return entropyBits(tok) >= (HEX_ONLY.test(tok) ? HEX_KEY_SPREAD_BITS : KEY_SPREAD_BITS);
  }
  return /^[A-Za-z]+$/.test(tok) && capitalPairs(tok) >= 2
    && classChangeRate(tok) >= 0.35 && entropyBits(tok) >= KEY_SPREAD_BITS;
}

/** A password's value: eight or more characters in three classes. */
function passwordShaped(tok: string): boolean {
  return !isNameOrLink(tok) && tok.length >= 8 && charClasses(tok) >= 3;
}

/**
 * The words after `from`, at most `CUE_WINDOW`, quotes, markdown emphasis and leading and trailing
 * punctuation stripped: those on the same line, or, when a colon or an equals sign and nothing
 * else follows the cue on its line, those on the next line that holds any.
 */
function wordsAfter(text: string, from: number): string[] {
  const rest = text.slice(from);
  const lines = rest.split('\n');
  const own = lines[0]!;
  const line = /^[*_\s]*[:=][*_\s]*$/.test(own) ? (lines.slice(1).find((l) => l.trim().length > 0) ?? '') : own;
  return line.split(/[\s"'`„“”]+/)
    .map((w) => w.replace(/^[*_:=(<[]+|[*_.,;:!?)>\]]+$/g, ''))
    .filter((w) => w.length > 0)
    .slice(0, CUE_WINDOW);
}

/**
 * Why a message a mandate's helper typed reads as carrying a credential, or `null` when it does
 * not. Wider than `maskCredentialInput`, which the run route applies to every message: in a
 * mandate's turn no key is taken at all, so a key without a vendor's prefix is caught as well,
 * from its context. In order:
 *   1. a vendor shape or a JWT (`maskCredentialInput`), a private key block, and the further vendor
 *      shapes in `MANDATE_EXTRA_SHAPES`;
 *   2. a bearer header or user:pass in a URL;
 *   3. a cue word (key, token, secret …) followed, within the next four words on its line (or on
 *      the next line, when a colon ends the cue's line), by a key-shaped word; a password cue
 *      (Passwort, Kennwort, password, not as the first part of a compound such as
 *      "Passwort-Manager") followed by a password- or key-shaped word that is the next word or
 *      comes after one linking word;
 *   4. a message that is one word (a code fence around it allowed), at least 20 characters, with an
 *      unbroken letter-and-digit run of 16 or more holding upper case, lower case and digits that
 *      change class as often as a random key does, and that is not a Stripe object's id — a key
 *      pasted on its own. A random-looking id pasted alone, such as a Google Drive file id, reads
 *      as one too; a link to it does not.
 * Returns a fixed label, never any part of the text.
 */
export function mandateCredentialInput(text: string): string | null {
  return mandateCredentialIn(text) ?? (HAS_UNTRUSTED_SEPARATOR.test(text) ? mandateCredentialIn(separatorsAsSpaces(text)) : null);
}

/** The characters `stripUntrustedSeparators` (sanitize.ts) replaces with a space; the second reading is
 *  needed only when one is there. `separatorsAsSpaces` is that function as one native replace — the
 *  character loop cost over a second on a document of a few megabytes. Pinned equal to it over every
 *  code point by `mandate-credential-input.test.ts`. */
const UNTRUSTED_SEPARATOR = '[\\u0000-\\u0008\\u000b\\u000c\\u000e-\\u001f\\u007f-\\u009f\\u2028\\u2029]';
const HAS_UNTRUSTED_SEPARATOR = new RegExp(UNTRUSTED_SEPARATOR);
const UNTRUSTED_SEPARATORS = new RegExp(UNTRUSTED_SEPARATOR, 'g');
export function separatorsAsSpaces(text: string): string {
  return text.replace(UNTRUSTED_SEPARATORS, ' ');
}

/**
 * Both credential checks read a text twice: as it came, and as the engine stores and sends it on —
 * `stripUntrustedSeparators` turns a control character or an exotic line separator into a space,
 * and that can complete a form the raw text broke (`Bearer\u0001<token>` becomes `Bearer <token>`).
 */
function mandateCredentialIn(text: string): string | null {
  const shaped = maskCredentialInput(text).labels[0];
  if (shaped !== undefined) return shaped;
  const formed = firstShapeIn(text, [...MANDATE_EXTRA_SHAPES, ...CONTEXT_SHAPES]);
  if (formed !== null) return formed;
  for (const cue of text.matchAll(CREDENTIAL_CUE)) {
    const end = (cue.index ?? 0) + cue[0].length;
    const words = wordsAfter(text, end);
    if (PASSWORD_CUE.test(cue[0])) {
      // "Passwort-Manager", "Kennwort-Hinweis": a compound word, not a password cue. Only here — a
      // key cue joined by a hyphen ("Token-Wert: <key>", "key-<key>") still counts.
      if (text[end] === '-') continue;
      // A password is short and word-like: it counts only where it is plainly the value (the next
      // word, or after one linking word).
      const plain = PASSWORD_LINK.test(words[0] ?? '') ? words[1] : words[0];
      if (plain !== undefined && (passwordShaped(plain) || keyShaped(plain))) return 'password';
      continue;
    }
    if (words.some(keyShaped)) return 'credential after a cue word';
  }
  const lone = text.trim().replace(/^```[\w-]*\s*/, '').replace(/\s*```$/, '');
  if (
    !/\s/.test(lone) && lone.length >= 20 && !isNameOrLink(lone) && !/^sha(?:256|384|512)-/.test(lone)
    && !NON_SECRET_ID.test(lone)
    && (lone.match(/[A-Za-z0-9]{16,}/g) ?? []).some((run) =>
      /[A-Z]/.test(run) && /[a-z]/.test(run) && /[0-9]/.test(run) && classChangeRate(run) >= 0.35)
  ) return 'credential on its own';
  return null;
}

/**
 * Whether a document a mandate's helper uploads holds a credential, read by its form: a vendor's
 * key, a JWT or a private key block (`maskCredentialInput`), a key of the forms only a helper is
 * likely to paste (`MANDATE_EXTRA_SHAPES`), a bearer header or user:pass in a URL. When the first
 * reading finds none and the document holds one of the characters in `UNTRUSTED_SEPARATOR`, a second
 * reading takes those as spaces and looks for a private key's BEGIN line and the context forms
 * (`joinedBySpaceIn`). Returns a fixed label, never any part of the text.
 */
export function mandateDocumentCredential(text: string): string | null {
  return documentCredentialIn(text) ?? (HAS_UNTRUSTED_SEPARATOR.test(text) ? joinedBySpaceIn(separatorsAsSpaces(text)) : null);
}

/**
 * The second reading of a document: a private key's BEGIN line and the context forms (`CONTEXT_SHAPES`:
 * a bearer header, user:pass in a URL). Apart from the private key block, whose BEGIN line this reading
 * covers, the shapes in `maskCredentialInput` and `MANDATE_EXTRA_SHAPES` contain no whitespace; a shape
 * added there that does belongs in this reading as well.
 */
function joinedBySpaceIn(text: string): string | null {
  if (KEY_BLOCK_HEAD.test(text)) return 'private key';
  return firstShapeIn(text, CONTEXT_SHAPES);
}

function documentCredentialIn(text: string): string | null {
  const shaped = maskCredentialInput(text).labels[0];
  if (shaped !== undefined) return shaped;
  const formed = firstShapeIn(text, [...MANDATE_EXTRA_SHAPES, ...CONTEXT_SHAPES]);
  if (formed !== null) return formed;
  return null;
}

/**
 * Mask known SHAPES and known VALUES in one pass, over the ORIGINAL text.
 *
 * Running the two maskers in sequence is unsafe in BOTH orders, and that is
 * measured, not cautious. Values first: a stored two-character value inside an
 * `sk-ant-…` key becomes `***`, `*` is in no pattern character class, the rule
 * stops matching and thirty characters of the key ship in cleartext. Shapes
 * first: a stored value straddling a shape boundary survives the same way.
 * Neither order dominates — each has a case where the other is safe.
 *
 * Sequencing is unsafe because each pass rewrites the text the next one reads.
 * So both passes read the ORIGINAL, contribute spans, and the union is redacted
 * once. A span the value pass finds cannot hide one the pattern pass would have
 * found, in either direction.
 *
 * (The docblock this replaces claimed masking "only shortens" the text, so the
 * exact pass could not hide a shape. It does not: a value of four characters or
 * fewer becomes `***` (today every value under 16), so `xx ab yy` grows by one.)
 */
/** Shortest JSON-blob leaf the export masker hides on its own: below it a leaf is a label, not a credential. */
const EXPORT_MASK_LEAF_MIN = 12;
/** The shortest form the export's byte scan of non-text files looks for. */
export const EXPORT_SCAN_MIN = 8;

/**
 * The values the data export masks, derived from the stored ones. A secret is not only written
 * down whole: an OAuth or app-password secret is a JSON blob whose refresh token can appear on its
 * own, and any value can appear JSON-escaped (once or twice: a tool result inside a JSON column),
 * base64-encoded or URL-encoded. Each stored value contributes itself, the string leaves of its
 * JSON (at least `EXPORT_MASK_LEAF_MIN` characters), and those forms of each: JSON-escaped once
 * and twice, base64 and base64url at the value's own alignment and, from `EXPORT_SHIFT_MIN`
 * characters on, at the three offsets inside a longer text ({@link shiftedBase64}), and URL-encoded.
 */
/** Shortest value whose base64 is also derived at a shifted offset: below it the run is too short to tell. */
const EXPORT_SHIFT_MIN = 12;

/**
 * The base64 characters a value's bytes decide alone when `k` (0, 1, 2) other bytes come before it
 * and an unknown number after it: the full groups of the padded buffer, without the first group
 * when something precedes the value (it mixes in those bytes) and without the trailing partial group.
 */
export function shiftedBase64(bytes: Buffer): string[] {
  const out: string[] = [];
  for (let k = 0; k < 3; k++) {
    const enc = Buffer.concat([Buffer.alloc(k), bytes]).toString('base64');
    const start = k === 0 ? 0 : 4;
    const end = Math.floor((k + bytes.length) / 3) * 4;
    if (end - start >= 8) out.push(enc.slice(start, end));
  }
  return out;
}

export function exportMaskValues(values: readonly string[]): string[] {
  const out = new Set<string>();
  const leaves = (v: unknown, into: string[]): void => {
    if (typeof v === 'string') { if (v.length >= EXPORT_MASK_LEAF_MIN) into.push(v); return; }
    if (Array.isArray(v)) { for (const x of v) leaves(x, into); return; }
    if (v !== null && typeof v === 'object') for (const x of Object.values(v as Record<string, unknown>)) leaves(x, into);
  };
  for (const value of values) {
    if (value.length < 2) continue;
    const base = [value];
    try {
      const parsed: unknown = JSON.parse(value);
      if (parsed !== null && typeof parsed === 'object') leaves(parsed, base);
    } catch { /* not JSON: the value alone */ }
    for (const c of base) {
      out.add(c);
      const once = JSON.stringify(c).slice(1, -1);
      out.add(once);
      out.add(JSON.stringify(once).slice(1, -1));
      out.add(Buffer.from(c, 'utf8').toString('base64'));
      out.add(Buffer.from(c, 'utf8').toString('base64url'));
      out.add(encodeURIComponent(c));
      // base64 of a value inside a longer text (`user:` + a password in Basic auth) does not start
      // on the value's own alignment and does not end on it: for each of the three offsets, the
      // run of full groups that only the value's bytes decide.
      if (c.length >= EXPORT_SHIFT_MIN) for (const shifted of shiftedBase64(Buffer.from(c, 'utf8'))) {
        out.add(shifted);
        out.add(shifted.replace(/\+/g, '-').replace(/\//g, '_'));
      }
    }
  }
  return [...out];
}

/** Characters the URL parser percent-encodes in a path, beyond controls and non-ASCII. */
const PATH_ENCODED = new Set([' ', '"', '#', '<', '>', '?', '^', '`', '{', '}']);
/** The same as a parser writes it that leaves `^` in a path as it is (older URL parsers do). */
const PATH_ENCODED_KEEPING_CARET = new Set([...PATH_ENCODED].filter((c) => c !== '^'));
/** Characters the URL parser percent-encodes in the query of an http(s) URL, beyond controls and non-ASCII. */
const QUERY_ENCODED = new Set([' ', '"', '#', '<', '>', '\'']);
/** What the URL parser drops from its input before it reads it. */
const PARSER_DROPPED = new Set(['\t', '\n', '\r']);

/** `value` as the URL parser writes it into an http(s) path or query: tabs and line breaks
 *  dropped, in a path a backslash read as `/`, the set's characters, other controls and non-ASCII
 *  as UTF-8 percent-escapes in upper case. `undefined` for a lone surrogate. */
function parserEncoded(value: string, set: ReadonlySet<string>, inPath: boolean): string | undefined {
  let out = '';
  for (const ch of value) {
    if (PARSER_DROPPED.has(ch)) continue;
    if (inPath && ch === '\\') { out += '/'; continue; }
    const code = ch.codePointAt(0) ?? 0;
    // An ASCII character is escaped here: `encodeURIComponent` leaves some of the set as they are (`'`).
    if (code <= 0x7f && (code < 0x20 || code === 0x7f || set.has(ch))) out += `%${code.toString(16).toUpperCase().padStart(2, '0')}`;
    else if (code > 0x7f) {
      try { out += encodeURIComponent(ch); } catch { return undefined; }
    } else out += ch;
  }
  return out;
}

/**
 * Properties of a stored JSON value that are descriptive, never secret: what kind of credential
 * it is, where it is used, whom it belongs to, when it expires. A closed list, matched exactly
 * on the property name in lower case, wherever the property stands: every other property of a
 * stored JSON value is part of the secret, a name not on this list included.
 */
const BLOB_DESCRIPTIVE_KEYS: ReadonlySet<string> = new Set([
  // A Google service-account key file: its kind, endpoints and identity.
  'type',
  'token_uri',
  'auth_uri',
  'auth_provider_x509_cert_url',
  'client_x509_cert_url',
  'universe_domain',
  'project_id',
  'client_id',
  'client_email',
  'private_key_id',
  // A mail account (`StoredCredentials`): the account address and when it was stored. `user`
  // beside a password ({@link isDescriptive}).
  'user',
  'storedat',
  // A Google or Microsoft sign-in (`TokenData`): the account, its tenant, what it may do, when it expires.
  'email',
  'tid',
  'scopes',
  'scope',
  'expires_at',
  'expires_in',
  // A Google sign-in: the grant in the engine's ledger the token belongs to.
  'grant_id',
  // An OAuth token answer: the kind of token.
  'token_type',
  // Identifiers of an account or a key, not the key.
  'account_id',
  'key_id',
]);

/** An integer from this value up is taken as a part of a stored JSON value (a PIN, an account
 *  number). */
const BLOB_NUMBER_MIN = 100_000;

/** Whether property `key` of `object` is descriptive ({@link BLOB_DESCRIPTIVE_KEYS}). */
function isDescriptive(key: string, object: Record<string, unknown>): boolean {
  const name = key.toLowerCase();
  if (!BLOB_DESCRIPTIVE_KEYS.has(name)) return false;
  if (name !== 'user') return true;
  return Object.entries(object).some(([k, x]) => ['pass', 'password'].includes(k.toLowerCase()) && typeof x === 'string' && x !== '');
}

/** A number of a stored JSON value: the value `JSON.parse` makes of it, and the digits as they stand
 *  in the stored text. The two differ for an integer beyond the exactly representable range (its
 *  last digits are lost) and for one written with an exponent. */
class StoredNumber {
  constructor(readonly parsed: number, readonly source: string) {}
}

/** A stored JSON value parsed with each number kept as a {@link StoredNumber}. A reviver runs out of
 *  stack on a value nested a few thousand levels deep, where a plain parse does not; such a value
 *  is parsed plainly, its numbers as `JSON.parse` writes them. */
function parseKeepingNumbers(value: string): unknown {
  try {
    return JSON.parse(value, (_key: string, v: unknown, ...context: unknown[]) => {
      if (typeof v !== 'number') return v;
      const source = (context[0] as { source?: unknown } | undefined)?.source;
      return new StoredNumber(v, typeof source === 'string' ? source : String(v));
    });
  } catch (err) {
    if (err instanceof RangeError) return JSON.parse(value);
    throw err;
  }
}

/** The parts of a stored JSON value, at any depth: its strings, and its integers from
 *  {@link BLOB_NUMBER_MIN} up, as they stand in the stored text and as `JSON.parse` writes them.
 *  A string or an array of strings directly under a descriptive property ({@link isDescriptive}) is
 *  descriptive; an object under one is read like any other. A stored JSON value is secret as a
 *  whole, so a part of it is masked on its own. */
function blobLeaves(value: string): string[] {
  let parsed: unknown;
  try { parsed = parseKeepingNumbers(value); } catch { return []; }
  if (parsed === null || typeof parsed !== 'object' || parsed instanceof StoredNumber) return [];
  const out: string[] = [];
  const walk = (v: unknown, descriptive: boolean): void => {
    if (typeof v === 'string') { if (!descriptive && v.length >= 2) out.push(v); return; }
    if (v instanceof StoredNumber) {
      if (!descriptive && Number.isInteger(v.parsed) && Math.abs(v.parsed) >= BLOB_NUMBER_MIN) out.push(v.source, String(v.parsed));
      return;
    }
    if (typeof v === 'number') { if (!descriptive && Number.isInteger(v) && Math.abs(v) >= BLOB_NUMBER_MIN) out.push(String(v)); return; }
    if (Array.isArray(v)) { for (const x of v) walk(x, descriptive); return; }
    if (v !== null && typeof v === 'object') {
      const object = v as Record<string, unknown>;
      for (const [k, x] of Object.entries(object)) walk(x, isDescriptive(k, object));
    }
  };
  walk(parsed, false);
  return out;
}

/**
 * The forms a stored value takes in a text the engine itself builds from it, the value itself
 * included: each value and each part of a stored JSON value ({@link blobLeaves}), and of each of these JSON-escaped once and twice, base64 and
 * base64url (also the runs a value decides inside a longer encoded text, {@link shiftedBase64}),
 * URL-component-encoded, and as the URL parser writes it into a path or a query. A value that
 * can be a host name also as the parser writes a host: in lower case and in its ASCII form, but
 * not as an IPv4 address the parser reads a number as. The derived forms are the ones the engine
 * writes. `credentialsInside: false` for values whose
 * credentials inside are already listed on their own (the engine's env values, whose top-level
 * names an operator chose).
 */
export function storedValueForms(values: readonly string[], opts?: { credentialsInside?: boolean }): string[] {
  const inside = opts?.credentialsInside ?? true;
  const out = new Set<string>();
  for (const value of values) {
    if (value.length < 2) continue;
    for (const c of inside ? [value, ...blobLeaves(value)] : [value]) {
      out.add(c);
      const once = JSON.stringify(c).slice(1, -1);
      out.add(once);
      out.add(JSON.stringify(once).slice(1, -1));
      const bytes = Buffer.from(c, 'utf8');
      out.add(bytes.toString('base64'));
      out.add(bytes.toString('base64url'));
      try { out.add(encodeURIComponent(c)); } catch { /* a lone surrogate: no such form */ }
      if (c.length >= EXPORT_SHIFT_MIN) for (const shifted of shiftedBase64(bytes)) {
        out.add(shifted);
        out.add(shifted.replace(/\+/g, '-').replace(/\//g, '_'));
      }
      for (const [set, inPath] of [[PATH_ENCODED, true], [PATH_ENCODED_KEEPING_CARET, true], [QUERY_ENCODED, false]] as const) {
        const encoded = parserEncoded(c, set, inPath);
        if (encoded !== undefined && encoded.length >= 2) out.add(encoded);
      }
      if (HOST_NAME_CHARS.test(c)) {
        out.add(c.toLowerCase());
        const ascii = domainToASCII(c);
        if (ascii.length >= 2 && !IPV4.test(ascii)) out.add(ascii);
      } else if (HOST_WITH_PORT.test(c)) out.add(c.toLowerCase());
    }
  }
  return [...out];
}

/** A derived form below this length is matched as a whole token (`wholeTokenBelow`). */
const DERIVED_WHOLE_TOKEN_BELOW = 8;

/** The derived forms of the last value lists asked for, so a mask on every result does not
 *  derive them again for the same values. */
let formsCache: { key: string; derived: string[] } | undefined;

function derivedForms(stored: readonly string[], env: readonly string[]): string[] {
  const key = JSON.stringify([stored, env]);
  if (formsCache?.key !== key) {
    const own = new Set([...stored, ...env]);
    const forms = [...storedValueForms(stored), ...storedValueForms(env, { credentialsInside: false })];
    formsCache = { key, derived: [...new Set(forms)].filter((f) => !own.has(f)) };
  }
  return formsCache.derived;
}

/**
 * The mask on a text that goes to the model: every stored value wherever it occurs, as before,
 * and every form {@link storedValueForms} derives from it; a derived form below
 * {@link DERIVED_WHOLE_TOKEN_BELOW} is matched as a whole token.
 */
function maskStoredForms(text: string, stored: readonly string[], env: readonly string[]): string {
  const spans = valueSpans(text, [...stored, ...env]);
  for (const span of valueSpans(text, derivedForms(stored, env), { wholeTokenBelow: DERIVED_WHOLE_TOKEN_BELOW })) spans.push(span);
  return maskSpans(text, spans);
}

export function maskSecretsAndPatterns(
  text: string,
  values: readonly string[],
  opts?: { includeGeneric?: boolean; wholeTokenBelow?: number | undefined },
): string {
  // `suffix`: whether this span alone could show its last four. A merged span shows them only
  // if every span in it could, since the union's last four may belong to a short one.
  const spans: MaskSpan[] = [];

  const patterns = opts?.includeGeneric === true ? SECRET_PATTERNS_SCAN : SECRET_PATTERNS_SCAN.slice(0, -1);
  for (const global of patterns) {
    for (const m of text.matchAll(global)) {
      if (m.index !== undefined) spans.push({ start: m.index, end: m.index + m[0].length, suffix: matchShowsSuffix(m[0]) });
    }
  }

  // A loop, not a spread: a long text can hold more matches than a call takes arguments.
  for (const span of valueSpans(text, values, opts)) spans.push(span);
  return maskSpans(text, spans);
}

/** A stretch of a text to mask, and whether its mask may show its last four characters. */
interface MaskSpan { start: number; end: number; suffix: boolean }

/** Options of the value masks. */
export interface ValueMaskOptions {
  /**
   * A value below this many characters is matched as a whole token: no letter or digit
   * (`\p{L}`, `\p{N}`) right before or after it; the start and end of the text count as an edge,
   * and so does a JSON escape right before it (a backslash and one of b, f, n, r, t, or a
   * backslash, u and four hex digits), so a value at the start of a line inside JSON text is
   * matched. A longer value is matched wherever it occurs. Absent: every value wherever it occurs.
   */
  wholeTokenBelow?: number | undefined;
}

const TOKEN_CHAR = /[\p{L}\p{N}]/u;
/** A JSON escape that ends right where the text is cut: a backslash and b, f, n, r, t, or u and four hex digits. */
const JSON_ESCAPE_AT_END = /\\(?:[bfnrt]|u[0-9a-fA-F]{4})$/;

/**
 * Whether the occurrence `text[at, at + length)` has no letter or digit on either side. A JSON
 * escape right before it counts as an edge: its last character is a letter or digit of the escape.
 */
function standsAlone(text: string, at: number, length: number): boolean {
  // The character before: two code units back when it is the low half of a surrogate pair.
  const back = at >= 2 && /[\uDC00-\uDFFF]/.test(text[at - 1] ?? '') ? at - 2 : at - 1;
  const before = at > 0 ? String.fromCodePoint(text.codePointAt(back) ?? 0) : '';
  const after = at + length < text.length ? String.fromCodePoint(text.codePointAt(at + length) ?? 0) : '';
  const edgeBefore = !TOKEN_CHAR.test(before) || JSON_ESCAPE_AT_END.test(text.slice(Math.max(0, at - 6), at));
  return edgeBefore && !TOKEN_CHAR.test(after);
}

/** Every occurrence of every value in `text`, as spans over the text as given. */
function valueSpans(text: string, values: readonly string[], opts?: ValueMaskOptions): MaskSpan[] {
  const spans: MaskSpan[] = [];
  const below = opts?.wholeTokenBelow ?? 0;
  for (const value of values) {
    // Single characters would match everywhere; the store applies the same floor.
    if (value.length < 2) continue;
    const whole = value.length < below;
    let from = 0;
    for (;;) {
      const at = text.indexOf(value, from);
      if (at === -1) break;
      if (!whole || standsAlone(text, at, value.length)) spans.push({ start: at, end: at + value.length, suffix: value.length >= MASK_SUFFIX_MIN_LENGTH });
      // One step on, not past the match: a value that overlaps itself (`XYZXYZ` in `XYZXYZXYZ`)
      // is found again, and the merge joins the spans.
      from = at + 1;
    }
  }
  return spans;
}

/**
 * Mask `spans` of `text`, all found over the text as given: overlapping and touching spans merge
 * into one mask first, so two values that overlap leave no part of either in clear.
 */
function maskSpans(text: string, spans: MaskSpan[]): string {
  if (spans.length === 0) return text;

  spans.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: MaskSpan[] = [];
  for (const span of spans) {
    const last = merged[merged.length - 1];
    // `<=`, not `<`: touching spans merge into one mask. That is presentation, because the
    // merged span shows its last four only when every span in it could (`suffix`); without
    // that, two touching 8-character values would show four characters of the second.
    if (last && span.start <= last.end) {
      last.end = Math.max(last.end, span.end);
      last.suffix = last.suffix && span.suffix;
    } else merged.push({ ...span });
  }

  let out = '';
  let cursor = 0;
  for (const span of merged) {
    out += text.slice(cursor, span.start);
    const matched = text.slice(span.start, span.end);
    const mask = span.suffix ? maskValue(matched) : '***';
    // A value made of the mask's own characters (`***`) would stand in its own mask.
    out += mask.includes(matched) ? '[redacted]' : mask;
    cursor = span.end;
  }
  return out + text.slice(cursor);
}

interface InternalSecret {
  name: string;
  value: string;
  scope: SecretScope;
  loadedAt: number;
  ttlMs: number; // 0 = no expiry
}

/**
 * Env-registry secrets that are identities, not credentials. Masking them would hide the
 * owner's own address, or a public OAuth app id, in every tool result that names them.
 */
const ENV_SECRETS_NOT_MASKED: ReadonlySet<string> = new Set([
  'LYNOX_MANAGED_CUSTOMER_EMAIL',
  'GOOGLE_CLIENT_ID',
]);

/**
 * The shortest env secret the maskers see. A text mask that matches values below some length only
 * as whole words keeps every env secret matched wherever it occurs while that length is at most
 * this one (the thread debug export takes it as its own).
 */
export const MIN_ENV_SECRET_LENGTH = 8;

/**
 * The values of the engine's own env secrets (the registry rows marked `secret`), read
 * from `process.env` at call time so a key the engine sets after this store exists (the
 * vault key, `engine-init.ts`) is still masked. Mask-only: they never enter `secrets`, so
 * nothing resolves, lists or advertises them.
 *
 * It covers the case without an attacker, where a value read once would otherwise stay in the
 * thread and go to the model provider in clear.
 *
 * A value under {@link MIN_ENV_SECRET_LENGTH} is skipped: an operator's `{}` or a word like
 * `lynox` would otherwise be masked in every text, and every text holding it refused by
 * the `containsSecret` gates. No real credential is that short.
 */
function engineEnvSecretValues(): string[] {
  const values: string[] = [];
  const add = (value: string | undefined): void => {
    if (value && value.length >= MIN_ENV_SECRET_LENGTH) values.push(value);
  };
  for (const row of ENV_REGISTRY) {
    if (!row.secret || ENV_SECRETS_NOT_MASKED.has(row.name)) continue;
    const value = process.env[row.name];
    add(value);
    // A JSON value is masked whole, and a credential inside it on its own as well: a run can
    // print one key of the object without the rest.
    if (row.valueKind === 'json' && value) for (const leaf of credentialLeavesOfJson(value)) add(leaf);
  }
  // Provider keys a self-hosted engine reads from its environment by slot name, which the
  // registry does not list (they are the owner's, not the platform's).
  for (const name of [...PROVIDER_KEY_SLOTS, ...ENV_PROVIDER_KEYS_OUTSIDE_SLOTS]) {
    if (!OPTIONAL_CREDENTIAL_SLOTS.has(name)) add(process.env[name]);
  }
  for (const value of processSecrets) add(value);
  return values;
}

/**
 * Slots of local servers that take a key without needing one (`credential_optional`): operators
 * set a placeholder there (`lm-studio`, `not-needed`), and masking it would hide the word, and
 * refuse every text holding it, wherever it appears.
 */
const OPTIONAL_CREDENTIAL_SLOTS: ReadonlySet<string> = new Set(
  LLM_CATALOG.filter((e) => e.credential_optional === true && typeof e.vault_slot === 'string').map((e) => e.vault_slot as string),
);

/** Environment keys an engine reads as provider credentials beside {@link PROVIDER_KEY_SLOTS}. */
const ENV_PROVIDER_KEYS_OUTSIDE_SLOTS: readonly string[] = Object.freeze(['LYNOX_INBOX_MISTRAL_API_KEY']);

/** A property name under which a JSON env value keeps a credential. */
const CREDENTIAL_PROPERTY = /key|secret|token|password|credential/i;

/**
 * The string values of `json` held under a credential-named property ({@link CREDENTIAL_PROPERTY}),
 * at any depth. Only those: a model id or a base URL in the same object is no secret, and masking
 * it would hide it in every text that names it. Not JSON: none.
 */
function credentialLeavesOfJson(json: string): string[] {
  let parsed: unknown;
  try { parsed = JSON.parse(json); } catch { return []; }
  const out: string[] = [];
  // The top level's property names are names the operator chose (a profile, a tier) and decide
  // nothing: a profile named `monkey` or `token-saver` must not make its model id and base URL
  // credentials. Below it, a credential-named property makes everything under it one, nested
  // objects and arrays included.
  const walk = (v: unknown, underCredential: boolean, topLevel: boolean): void => {
    if (typeof v === 'string') { if (underCredential) out.push(v); return; }
    if (Array.isArray(v)) { for (const x of v) walk(x, underCredential, topLevel); return; }
    if (v !== null && typeof v === 'object') {
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
        walk(x, underCredential || (!topLevel && CREDENTIAL_PROPERTY.test(k)), false);
      }
    }
  };
  walk(parsed, false, true);
  return out;
}

/**
 * Credentials the process holds that come from neither the environment nor the vault (the web
 * push private key, read from its own file). Mask-only, like the env values: registered once by
 * the code that loads them, never listed or resolved.
 */
const processSecrets = new Set<string>();

/** Mask `value` wherever the engine's own env secrets are masked. */
export function registerProcessSecret(value: string): void {
  if (value.length >= MIN_ENV_SECRET_LENGTH) processSecrets.add(value);
}

/**
 * Whether a parsed host name holds one of `values` the way a host is read. A host goes out
 * lower-cased (the URL parser folds it, DNS and TLS compare names without case), so a stored
 * `Sk-Live-Canary` in `sk-live-canary.h.example` is the same value on the wire while the exact
 * mask misses it. `host` is what the parser wrote, never the request's text: the parser's rules
 * (user info, a backslash read as a slash, a tab dropped) decide what goes out, and reading the
 * text instead rebuilds them one by one. The host is read as it goes out and with its labels as
 * Unicode (`domainToUnicode`): a value outside ASCII is found inside a longer punycode label, and a
 * value written into a punycode label as its ASCII part is found on the wire, where decoding would
 * break it up. A value
 * is compared lower-cased and as the parser maps it (`domainToASCII`, back to Unicode: a final
 * sigma, a full-width value); that form is taken only for a value a host name can hold, since the
 * parser cuts the rest at the first delimiter (`x/y` is `x`). A number the parser reads as an IPv4
 * address counts only as the whole host: its dotted form shares no characters with the value, and
 * as part of a host it would refuse names that send nothing stored. Only for a host: a path, a
 * query or a header keeps its case, and folding there would refuse writes that send nothing.
 */
export function holdsValueAsHost(host: string, values: readonly string[]): boolean {
  const onWire = host.toLowerCase();
  const asRead = domainToUnicode(host); // '' for a host that does not decode: read on the wire alone
  for (const value of values) {
    if (value.length < 2) continue; // the floor `containsSecret` keeps
    const folded = value.toLowerCase();
    if (onWire.includes(folded) || asRead.includes(folded)) return true;
    const asHostName = HOST_NAME_CHARS.test(value) ? domainToASCII(value) : '';
    if (asHostName.length < 2) continue;
    if (IPV4.test(asHostName)) {
      if (host === asHostName) return true;
      continue;
    }
    const mapped = domainToUnicode(asHostName);
    if (onWire.includes(asHostName) || (mapped.length >= 2 && asRead.includes(mapped))) return true;
  }
  return false;
}
/** Characters a value may hold to be read as a host name: no delimiter, space or escape. */
const HOST_NAME_CHARS = /^[^\s/\\?#@:%[\]]+$/u;
/** A host name with a port: the parser writes its host part in lower case too. */
const HOST_WITH_PORT = /^[^\s/\\?#@:%[\]]+:\d{1,5}$/u;
const IPV4 = /^\d+\.\d+\.\d+\.\d+$/;

/**
 * The engine's own env secrets masked in `text`, for a caller that holds no store (a
 * headless workflow step): the values belong to the process, not to a store.
 */
export function maskEngineEnvSecrets(text: string): string {
  return maskStoredForms(text, [], engineEnvSecretValues());
}

/** {@link holdsValueAsHost} over the engine's own env secrets, for a caller that holds no store. */
export function engineEnvSecretHeldAsHost(host: string): boolean {
  return holdsValueAsHost(host, engineEnvSecretValues());
}

/** Below this length the mask shows no character of the value: four of five, or half of eight,
 *  would be most of it. From it on, the last four identify a key the way a provider dashboard does. */
const MASK_SUFFIX_MIN_LENGTH = 16;

/** The one mask for a secret value, wherever one is shown: `***` + its last four characters,
 *  or `***` alone when the value is shorter than {@link MASK_SUFFIX_MIN_LENGTH}. */
function maskValue(value: string): string {
  if (value.length < MASK_SUFFIX_MIN_LENGTH) return '***';
  return `***${value.slice(-4)}`;
}

/** Whether a credential-shaped match may show its last four. A credential in a URL
 *  (`scheme://user:password@`) ends in the password, whatever the match's length. */
function matchShowsSuffix(match: string): boolean {
  return match.length >= MASK_SUFFIX_MIN_LENGTH && !match.includes('://');
}

/** The mask of a credential-shaped match: {@link maskValue}, except that a credential in a URL
 *  shows none of its characters (see {@link matchShowsSuffix}). */
function maskMatch(match: string): string {
  return matchShowsSuffix(match) ? maskValue(match) : '***';
}

/**
 * Replace every value in `values` that occurs in `text` with its mask. Every occurrence is found
 * over the text as given and the spans merge ({@link maskSpans}): a value inside or overlapping
 * another is masked together with it, and no rest of either stays in clear.
 */
function maskValuesIn(text: string, values: readonly string[], opts?: ValueMaskOptions): string {
  return maskSpans(text, valueSpans(text, values, opts));
}

export class SecretStore implements SecretStoreLike {
  private readonly secrets = new Map<string, InternalSecret>();
  private readonly consented = new Set<string>();
  /** Names whose value `_loadFromEnv` took from the process environment. */
  private readonly envNames = new Set<string>();
  /** Values without a name: masked and detected like a secret, never listed or handed out.
   *  Read by `_maskedValues` alone. */
  private readonly maskOnlyValues: string[] = [];
  private readonly vault: SecretVault | null;

  isEnvironmentSecret(name: string): boolean {
    return this.envNames.has(name);
  }

  constructor(config?: LynoxUserConfig | undefined, vault?: SecretVault | undefined) {
    this.vault = vault ?? null;
    this._loadFromEnv();
    if (this.vault) {
      this._loadFromVault();
    }
    if (config) {
      this._loadFromConfig(config);
    }
  }

  private _loadFromEnv(): void {
    // 1. LYNOX_SECRET_* prefix — explicit secret injection
    const prefix = 'LYNOX_SECRET_';
    for (const [key, value] of Object.entries(process.env)) {
      if (key.startsWith(prefix) && value) {
        const name = key.slice(prefix.length);
        if (name.length === 0) continue;
        this.envNames.add(name);
        this.secrets.set(name, {
          name,
          value,
          scope: 'any',
          loadedAt: Date.now(),
          ttlMs: 0,
        });
      }
    }

    // 2. Well-known env vars — explicit runtime env always overrides vault.
    //    Without this, vault.getAll() in _loadFromVault() would shadow the env var
    //    and secretStore.resolve() would return a stale vault value.
    const wellKnownEnv: Array<[string, string]> = [
      ['ANTHROPIC_API_KEY', 'ANTHROPIC_API_KEY'],
      ['GOOGLE_CLIENT_SECRET', 'GOOGLE_CLIENT_SECRET'],
      // SEARCH_API_KEY / TAVILY_API_KEY pairing removed 2026-05-24 with the
      // Tavily backend. The vault entry (if any) is no longer resolved as a
      // search credential; SearXNG (URL only, no key) is the supported path.
    ];
    for (const [secretName, envVar] of wellKnownEnv) {
      const value = process.env[envVar];
      if (!value) continue;
      if (this.secrets.has(secretName)) continue; // LYNOX_SECRET_* already set
      this.envNames.add(secretName);
      this.secrets.set(secretName, {
        name: secretName,
        value,
        scope: 'any',
        loadedAt: Date.now(),
        ttlMs: 0,
      });
    }
  }

  private _loadFromVault(): void {
    if (!this.vault) return;
    const entries = this.vault.getAll();
    for (const [name, entry] of entries) {
      // Don't overwrite env/file secrets (they take precedence)
      if (this.secrets.has(name)) continue;
      this.secrets.set(name, {
        name,
        value: entry.value,
        scope: entry.scope,
        loadedAt: Date.now(),
        ttlMs: entry.ttlMs,
      });
      // Auto-consent vault secrets — the user explicitly saved them
      this.consented.add(name);
    }
  }

  private _loadFromConfig(config: LynoxUserConfig): void {
    // `api_key` is listed under the Anthropic name only where it is the Anthropic key. On
    // another base it is that provider's key: under the Anthropic name it would be shown as
    // one and, once consented to, handed out as one. There it is kept for the maskers only.
    const anthropic = configApiKeyIsAnthropicKey(config.provider);
    if (!anthropic) this.maskAlso(config.api_key);
    const wellKnown: Array<[string, string | undefined]> = [
      ['ANTHROPIC_API_KEY', anthropic ? config.api_key : undefined],
    ];

    for (const [name, value] of wellKnown) {
      if (!value) continue;
      // Don't overwrite if already loaded. A different value under the same name (the vault or
      // the environment holds another key, so the move into the vault skipped this one) stays in
      // config.json; the maskers still hide it.
      const loaded = this.secrets.get(name);
      if (loaded) {
        if (loaded.value !== value) this.maskAlso(value);
        continue;
      }
      this.secrets.set(name, {
        name,
        value,
        scope: 'any',
        loadedAt: Date.now(),
        ttlMs: 0,
      });
    }
  }

  /**
   * Masks and detects `value` like a secret without listing it or handing it out. For a key
   * that sits in a file the store was not built from as it is on disk: the engine's boot hands
   * the store a config whose `api_key` the environment or the vault has already replaced, so
   * the value config.json still holds would otherwise go unmasked.
   */
  maskAlso(value: string | undefined): void {
    // A short value (a proxy's placeholder such as `none`) is not a key, and masking it would
    // hide every text and refuse every host that contains it.
    if (value && value.length >= MIN_ENV_SECRET_LENGTH && !this.maskOnlyValues.includes(value)) this.maskOnlyValues.push(value);
  }

  getMasked(name: string): string | null {
    const secret = this.secrets.get(name);
    if (!secret) return null;
    return maskValue(secret.value);
  }

  /**
   * A check every {@link resolve} asks before it hands a value out, set by the engine as soon as
   * this store exists (`Engine.resolveGuard`: a token of a connection whose mandate has ended, and,
   * while the API profiles are not known, every vault name that could hold one). A guard that
   * throws withholds the value.
   */
  private resolveGuard: ((name: string) => boolean) | null = null;

  setResolveGuard(guard: ((name: string) => boolean) | null): void {
    this.resolveGuard = guard;
  }

  /**
   * `hash` of the value stored under `name` (an environment value over the vault, as
   * {@link resolve} reads it), or `''` when nothing is stored. It identifies WHICH credential
   * sits under the name, for the connection grants (`ApiStore`), so it asks none of `resolve`'s
   * questions about whether the value may be used now — consent, expiry, the resolve guard: a
   * withheld credential is still the same credential. The value goes into `hash` and nowhere
   * else (the engine passes a keyed hash, so a stored fingerprint of a weak password cannot be
   * attacked from a copy of the record), and the read is announced as its own action.
   */
  fingerprint(name: string, hash: (value: string) => string): string {
    const secret = this.secrets.get(name);
    channels.secretAccess.publish({ name, action: 'fingerprint' });
    return secret === undefined || secret.value === '' ? '' : hash(secret.value);
  }

  /**
   * The value {@link resolve} would hand out for `name`, or `null`: stored, not expired, consented
   * to, and let through by the resolve guard. The one place these four questions are asked, so
   * {@link resolve} and {@link holds} cannot drift apart.
   */
  private usableValue(name: string): string | null {
    const secret = this.secrets.get(name);
    if (!secret) return null;
    if (this.isExpired(name)) return null;
    if (!this.hasConsent(name)) return null;
    if (this.resolveGuard !== null) {
      try {
        if (!this.resolveGuard(name)) return null;
      } catch {
        return null;
      }
    }
    return secret.value;
  }

  resolve(name: string): string | null {
    const value = this.usableValue(name);
    if (value === null) return null;
    channels.secretAccess.publish({ name, action: 'resolve' });
    return value;
  }

  /**
   * Whether {@link resolve} would hand out a value for `name`, without reading it out: nothing is
   * returned and no `secretAccess` event is published, so a check that only asks "is it there?"
   * does not read in the audit trail as a credential read.
   */
  holds(name: string): boolean {
    return this.usableValue(name) !== null;
  }

  listNames(): string[] {
    return [...this.secrets.keys()];
  }

  /**
   * Every name with a row in the vault FILE. Not the same set as `listNames()`: the
   * map behind that is filled from the vault once, at construction, and code that
   * holds the vault itself writes past it afterwards (mail credentials through
   * `MailCredentialBackend`, Google OAuth tokens). Those rows are in the file and
   * never in the map.
   */
  listVaultNames(): string[] {
    return this.vault?.list().map(e => e.name) ?? [];
  }

  /** Rows in the vault file, or 0 without a vault. */
  get vaultRowCount(): number {
    return this.vault?.size ?? 0;
  }

  /**
   * Secret names the agent may see + reference. Excludes infrastructure secrets
   * (mail-account / OAuth / SMTP/IMAP / engine-internal) so they are never
   * advertised in the session briefing. `listNames()` still returns everything
   * for masking + the settings UI. A built-in provider's client secret is left out
   * too (`isPresetClientSecretName`): the engine reads it for the exchange, the model
   * has no use for it, and the agent refuses a reference to it.
   */
  listAgentVisibleNames(): string[] {
    return [...this.secrets.keys()].filter(n => !isInfraSecret(n) && !isPresetClientSecretName(n));
  }

  /**
   * Agent-visible stored names that reconcile against `requested` — the two near-miss
   * classes that otherwise loop the agent through "not in vault":
   *  1. NORMALIZED collision (uppercased, non-alphanumerics stripped) — a spelling
   *     variant (`Z_AI_API_KEY` vs a stored `ZAI_API_KEY`, both → `ZAIAPIKEY`).
   *  2. VENDOR namespace — the same leading UPPER_SNAKE token (`DATAFORSEO_API_LOGIN`
   *     vs a stored `DATAFORSEO_B64`), guarded by a generic-token stoplist so a
   *     generic first token (API/KEY/TOKEN/…) never groups every `API_*` secret.
   * Exact matches are excluded (not a mismatch); infra names are never surfaced
   * (listAgentVisibleNames already filters them); values never surface. Exact-first.
   */
  findNameMatches(requested: string): string[] {
    const norm = (s: string): string => s.toUpperCase().replace(/[^A-Z0-9]/g, '');
    const firstToken = (s: string): string => s.toUpperCase().split('_')[0] ?? '';
    // Generic leading tokens carry no vendor identity — matching on them would group
    // every unrelated API_*/KEY_* secret. A vendor match needs a distinctive first token.
    const GENERIC_TOKENS = new Set([
      'API', 'KEY', 'TOKEN', 'SECRET', 'AUTH', 'LOGIN', 'PASSWORD', 'PASS',
      'URL', 'ID', 'CLIENT', 'ACCESS', 'APP', 'USER', 'ACCOUNT', 'PUBLIC', 'PRIVATE',
    ]);
    const target = norm(requested);
    if (!target) return [];
    const reqVendor = firstToken(requested);
    const vendorMatchable = reqVendor.length >= 3 && !GENERIC_TOKENS.has(reqVendor);
    const visible = this.listAgentVisibleNames().filter(n => n !== requested);
    const exact = visible.filter(n => norm(n) === target);
    const vendor = vendorMatchable
      ? visible.filter(n => norm(n) !== target && firstToken(n) === reqVendor)
      : [];
    return [...exact, ...vendor];
  }

  /** Every value the maskers hide: the stored secrets, the nameless mask-only values and the
   *  engine's own env secrets. */
  private _maskedValues(): string[] {
    const values: string[] = [];
    for (const secret of this.secrets.values()) values.push(secret.value);
    values.push(...this.maskOnlyValues);
    values.push(...engineEnvSecretValues());
    return values;
  }

  containsSecret(text: string): boolean {
    for (const value of this._maskedValues()) {
      if (value.length < 2) continue; // skip single-char values to avoid false positives
      if (text.includes(value)) return true;
    }
    return false;
  }

  /** {@link holdsValueAsHost} over the stored values. The values never leave this object. */
  containsSecretAsHost(host: string): boolean {
    return holdsValueAsHost(host, this._maskedValues());
  }

  /**
   * Both maskers at once, over the original text — see
   * {@link maskSecretsAndPatterns}. The values never leave this object.
   */
  maskAll(text: string, opts?: { includeGeneric?: boolean }): string {
    return maskSecretsAndPatterns(text, this._maskedValues(), opts);
  }

  /** The mask on what goes to the model and into its records: every stored value, and the
   *  forms the engine itself writes it in ({@link maskStoredForms}). */
  maskSecrets(text: string): string {
    const stored: string[] = [];
    for (const secret of this.secrets.values()) stored.push(secret.value);
    stored.push(...this.maskOnlyValues);
    return maskStoredForms(text, stored, engineEnvSecretValues());
  }

  /**
   * The data export's masker: {@link maskAll} over the stored values AND the forms they take once
   * written down elsewhere ({@link exportMaskValues}). The values never leave this object.
   */
  maskForExport(text: string): string {
    return maskSecretsAndPatterns(text, exportMaskValues(this._maskedValues()));
  }

  /**
   * The data export's guard for file bytes: masks text with {@link maskForExport}, and says
   * whether raw bytes hold any of the export's forms of a stored value. Built once per export;
   * the values stay inside the closure, never in what it returns. `wholeTokenBelow` goes to both
   * text masks as {@link ValueMaskOptions} has it; the byte scan is the same either way.
   */
  exportGuard(opts?: ValueMaskOptions): {
    mask: (text: string) => string; maskListed: (text: string) => string; holds: (bytes: Buffer) => boolean; readonly maxNeedle: number;
  } {
    const values = exportMaskValues(this._maskedValues());
    const wholeTokenBelow = opts?.wholeTokenBelow;
    // The byte scan looks for forms of at least EXPORT_SCAN_MIN characters: shorter ones occur by
    // chance in almost any binary file and would withhold it.
    const needles = values.filter(v => v.length >= EXPORT_SCAN_MIN).map(v => Buffer.from(v, 'utf8'));
    return {
      mask: (text) => maskSecretsAndPatterns(text, values, { wholeTokenBelow }),
      // What the stored lists of facts get: the same, and the long-token shape on a text long enough
      // for the facts' own write check to read it, so a list carries nothing that check would have
      // refused. One pass over the text as stored: a value inside a long token masks the whole span.
      maskListed: (text) => maskSecretsAndPatterns(text, values, { includeGeneric: text.length >= GENERIC_SHAPE_MIN_TEXT, wholeTokenBelow }),
      holds: (bytes) => needles.some(n => bytes.includes(n)),
      maxNeedle: needles.reduce((m, n) => Math.max(m, n.length), 0),
    };
  }

  recordConsent(name: string): void {
    this.consented.add(name);
    channels.secretAccess.publish({ name, action: 'consent' });
  }

  hasConsent(name: string): boolean {
    return this.consented.has(name);
  }

  isExpired(name: string): boolean {
    const secret = this.secrets.get(name);
    if (!secret) return true;
    if (secret.ttlMs === 0) return false;
    return Date.now() - secret.loadedAt > secret.ttlMs;
  }

  /**
   * True when `set()` will persist rather than throw. Callers that want to write
   * a secret only opportunistically — a boot-time migration that has nothing to
   * migrate on a vault-less install — check this instead of catching the throw,
   * so a legitimately vault-less boot is not mistaken for a failure.
   */
  canPersist(): boolean {
    return this.vault !== null;
  }

  /**
   * True when the vault file holds a row under `name`, decryptable or not. A
   * write-once marker checks this rather than `resolve()`: under a different
   * LYNOX_VAULT_KEY the row exists and does not resolve.
   */
  hasVaultRow(name: string): boolean {
    return this.vault?.has(name) ?? false;
  }

  /**
   * Store a secret in the vault and in-memory cache.
   * Requires a vault to be configured.
   */
  set(name: string, value: string, scope?: SecretScope | undefined, ttlMs?: number | undefined): void {
    if (!this.vault) {
      throw new Error('Cannot set secrets without a vault. Set LYNOX_VAULT_KEY to enable the vault.');
    }
    this.vault.set(name, value, scope, ttlMs);
    this.secrets.set(name, {
      name,
      value,
      scope: scope ?? 'any',
      loadedAt: Date.now(),
      ttlMs: ttlMs ?? 0,
    });
    channels.secretAccess.publish({ name, action: 'store' });
    // A secret written through set() is one the caller already holds in
    // plaintext and just minted (e.g. fetch_token → store → resolve). Without
    // recording consent, resolve() returns null until the next process
    // restart re-loads the vault as consented — so the very next
    // engine-managed auth resolve fails ("mint one first") and the flow loops,
    // burning the OAuth grant. Consent-on-store keeps freshly stored secrets
    // resolvable in the same process.
    this.recordConsent(name);
  }

  /** Drop the vault's free pages and empty its WAL, if a vault is attached. */
  scrubFreedPages(): void {
    this.vault?.scrubFreedPages();
  }

  /**
   * Delete a secret from the vault and in-memory cache.
   * Returns true if the secret was deleted.
   */
  deleteSecret(name: string): boolean {
    const hadInMemory = this.secrets.delete(name);
    this.consented.delete(name);
    const hadInVault = this.vault?.delete(name) ?? false;
    if (hadInMemory || hadInVault) {
      channels.secretAccess.publish({ name, action: 'delete' });
    }
    return hadInMemory || hadInVault;
  }

  extractSecretNames(input: unknown): string[] {
    return extractSecretRefNames(input);
  }

  resolveSecretRefs(input: unknown): unknown {
    return resolveSecretRefsWith(input, (name) => this.resolve(name));
  }

  /**
   * Like extractSecretNames but returns only the names that DON'T resolve
   * (no in-memory match, no vault match). Used by the agent's pre-tool gate
   * to refuse-with-clear-error instead of silently sending literal
   * `secret:NAME` strings to the external service — staging 2026-05-18
   * incident: agent POSTed the unresolved `secret:` reference literal to
   * Shopify because the vault didn't have that name; Shopify echoed the
   * literal in the error message and the agent mis-diagnosed it as
   * "http_request tool limitation" and recommended self-host. With this
   * gate the agent gets "vault has no SHOPIFY_CLIENT_ID, store it via
   * ask_secret first" and can recover correctly.
   */
  findUnresolvedSecretRefs(input: unknown): string[] {
    const names = this.extractSecretNames(input);
    return names.filter((n) => this.resolve(n) === null);
  }

  /** Whether a vault is attached */
  get hasVault(): boolean {
    return this.vault !== null;
  }

  /** Number of loaded secrets */
  get size(): number {
    return this.secrets.size;
  }
}
