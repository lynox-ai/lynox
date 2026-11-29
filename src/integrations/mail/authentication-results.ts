// What the receiving server found when it checked a mail's sender (RFC 8601
// `Authentication-Results`). Every other header of a mail is written by its sender, and so can a
// header named `Authentication-Results` be: only the one the receiving server itself put on top,
// under its own authserv-id, says anything. A provider whose receiving server is known reads that
// one; a provider that cannot tell it from a forged one reads none.

/** The sender checks a mail passed at its receiving server, as far as they decide a rule. */
export interface MailAuthentication {
  /** The From domain DMARC passed for (`header.from`), lower case; unset when DMARC did not pass. */
  readonly dmarcPassFrom: string | undefined;
  /** The signing domains (`header.d`) of every DKIM signature that passed, lower case. */
  readonly dkimPassDomains: readonly string[];
}

/** A header value longer than this is not read: the sender adds to the server's checks' length. */
const HEADER_MAX_CHARS = 8192;
const DOMAIN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;

/** `text` without RFC 5322 comments (parenthesised, nesting, `\` escaping), quoted strings kept. */
function withoutComments(text: string): string {
  let out = '';
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '\\' && (quoted || depth > 0)) {
      if (depth === 0) out += c + (text[i + 1] ?? '');
      i++;
      continue;
    }
    if (depth === 0 && c === '"') { quoted = !quoted; out += c; continue; }
    if (!quoted && c === '(') { depth++; out += depth === 1 ? ' ' : ''; continue; }
    if (!quoted && c === ')' && depth > 0) { depth--; continue; }
    if (depth === 0) out += c;
  }
  return out;
}

/** `text` split at every `;` outside a quoted string. */
function splitResults(text: string): string[] {
  const parts: string[] = [];
  let quoted = false;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '\\' && quoted) { i++; continue; }
    if (c === '"') quoted = !quoted;
    else if (c === ';' && !quoted) { parts.push(text.slice(start, i)); start = i + 1; }
  }
  parts.push(text.slice(start));
  return parts.map((p) => p.trim());
}

/** A property value as a domain: `@` and a local part before it dropped, quotes removed. */
function domainValue(value: string): string | undefined {
  const unquoted = value.startsWith('"') && value.endsWith('"') && value.length >= 2 ? value.slice(1, -1) : value;
  const domain = unquoted.slice(unquoted.lastIndexOf('@') + 1).toLowerCase().replace(/\.$/, '');
  return domain.length <= 253 && DOMAIN.test(domain) ? domain : undefined;
}

/**
 * The checks of one `Authentication-Results` value, when it names `authservId` as the server
 * that made them; `undefined` for a value from any other server, or one that does not parse.
 * A method with several results (two DKIM signatures) is read for each.
 */
export function authenticationResults(value: string, authservId: string): MailAuthentication | undefined {
  if (value.length > HEADER_MAX_CHARS) return undefined;
  const [head, ...results] = splitResults(withoutComments(value));
  // The authserv-id, then an optional version number.
  const id = (head ?? '').split(/\s+/).filter((t) => t !== '')[0];
  if (id === undefined || id.toLowerCase() !== authservId.toLowerCase()) return undefined;
  let dmarcPassFrom: string | undefined;
  const dkimPassDomains: string[] = [];
  for (const result of results) {
    const tokens = result.split(/\s+/).filter((t) => t !== '');
    const verdict = /^([a-z0-9-]+)(?:\/[0-9]+)?=([a-z]+)$/i.exec(tokens[0] ?? '');
    if (!verdict) continue;
    const method = verdict[1]!.toLowerCase();
    if (verdict[2]!.toLowerCase() !== 'pass') continue;
    const props = new Map<string, string>();
    for (const token of tokens.slice(1)) {
      const eq = token.indexOf('=');
      if (eq <= 0) continue;
      const key = token.slice(0, eq).toLowerCase();
      // A property named twice is no clear statement: it counts as not there.
      props.set(key, props.has(key) ? '' : token.slice(eq + 1));
    }
    if (method === 'dmarc') {
      const from = domainValue(props.get('header.from') ?? '');
      // Two DMARC passes for different domains say nothing about either.
      if (from !== undefined) dmarcPassFrom = dmarcPassFrom === undefined || dmarcPassFrom === from ? from : '';
    } else if (method === 'dkim') {
      const d = domainValue(props.get('header.d') ?? '') ?? domainValue(props.get('header.i') ?? '');
      if (d !== undefined && !dkimPassDomains.includes(d)) dkimPassDomains.push(d);
    }
  }
  return { dmarcPassFrom: dmarcPassFrom === '' ? undefined : dmarcPassFrom, dkimPassDomains };
}

/**
 * The checks of a mail's topmost `Authentication-Results` header, the one its receiving server
 * adds above everything the sender wrote, when that server is `authservId`. `values` are the
 * header's values in the order they stand in the mail, top first. A header from that server
 * further down is not read: the sender may have written it, and only the top one is the server's.
 */
export function topAuthenticationResults(values: readonly string[], authservId: string): MailAuthentication | undefined {
  const top = values[0];
  return top === undefined ? undefined : authenticationResults(top, authservId);
}

/**
 * Whether the receiving server confirmed the mail's sender domain: DMARC passed for the domain of
 * its one From address. A mail with several From addresses is not confirmed, since DMARC speaks
 * for one domain. `checks` unset (no result read) is never confirmed.
 */
export function senderConfirmed(from: readonly { address: string }[], checks: MailAuthentication | undefined): boolean {
  if (checks?.dmarcPassFrom === undefined || from.length !== 1) return false;
  return domainValue(from[0]!.address) === checks.dmarcPassFrom;
}

/**
 * Whether the receiving server confirmed who sent a list's mail: a DKIM signature that passed was
 * made by the list-id's own domain or a parent of it (`news.shop.example` by `shop.example`). A
 * public suffix (`co.uk`, which `twoLabelSuffixes` names) signs for no list: anyone can sign below
 * it. `checks` unset (no result read) is never confirmed.
 */
export function listConfirmed(listId: string | undefined, checks: MailAuthentication | undefined, twoLabelSuffixes: ReadonlySet<string>): boolean {
  if (listId === undefined || checks === undefined) return false;
  const list = listId.toLowerCase();
  return checks.dkimPassDomains.some((d) => !twoLabelSuffixes.has(d) && (list === d || list.endsWith(`.${d}`)));
}
