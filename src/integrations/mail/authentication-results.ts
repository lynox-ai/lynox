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

/**
 * `text` with each comment (parenthesised) read as a space, quoted strings kept; `undefined` when
 * the value is shaped in a way a server's own text is not. A server copies text the sender chose
 * into its comments and properties (the envelope sender in an SPF comment, `smtp.mailfrom`), and
 * RFC 5322 reads a quote inside a comment as a plain character: a sender's `"x);dkim=pass …;"@…`
 * would close the comment and read as a result of its own. So a value is not read at all when a
 * comment holds a quote, a `;`, a backslash or a comment of its own, when a `)` stands outside a
 * comment, when a quoted string holds a parenthesis or a backslash, or when a comment or a quoted
 * string is left open.
 */
function withoutComments(text: string): string | undefined {
  let out = '';
  let inComment = false;
  let quoted = false;
  for (const c of text) {
    if (inComment) {
      if (c === ')') { inComment = false; out += ' '; continue; }
      if (c === '"' || c === ';' || c === '\\' || c === '(') return undefined;
      continue;
    }
    if (quoted) {
      if (c === '(' || c === ')' || c === '\\') return undefined;
      if (c === '"') quoted = false;
      out += c;
      continue;
    }
    if (c === '(') { inComment = true; continue; }
    if (c === ')') return undefined;
    if (c === '"') quoted = true;
    out += c;
  }
  return inComment || quoted ? undefined : out;
}

/** `text` split at every `;` outside a quoted string. */
function splitResults(text: string): string[] {
  const parts: string[] = [];
  let quoted = false;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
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
  const read = withoutComments(value);
  if (read === undefined) return undefined;
  const [head, ...results] = splitResults(read);
  // The authserv-id, then an optional version number.
  const id = (head ?? '').split(/\s+/).filter((t) => t !== '')[0];
  if (id === undefined || id.toLowerCase() !== authservId.toLowerCase()) return undefined;
  let dmarcPassFrom: string | undefined;
  const dkimPassDomains: string[] = [];
  // A method the server reports as passed and also as not passed is no clear statement: the
  // second may be text a sender slipped in. It counts as not passed.
  const notPassed = new Set<string>();
  for (const result of results) {
    const tokens = result.split(/\s+/).filter((t) => t !== '');
    const verdict = /^([a-z0-9-]+)(?:\/[0-9]+)?=([a-z]+)$/i.exec(tokens[0] ?? '');
    if (!verdict) continue;
    const method = verdict[1]!.toLowerCase();
    if (verdict[2]!.toLowerCase() !== 'pass') { notPassed.add(method); continue; }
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
  return {
    dmarcPassFrom: dmarcPassFrom === '' || notPassed.has('dmarc') ? undefined : dmarcPassFrom,
    dkimPassDomains: notPassed.has('dkim') ? [] : dkimPassDomains,
  };
}

/**
 * The checks of a mail's topmost `Authentication-Results` header, the one its receiving server
 * adds above everything the sender wrote, when that server is `authservId`. `values` are the
 * header's values in the order they stand in the mail, top first. A header from that server
 * further down is not read: the sender may have written it, and only the top one is the server's.
 * This holds only for a mail that server received and delivered itself. A mail that reached the
 * account another way (fetched from another mailbox over POP, imported or inserted through the
 * provider's API) may carry no result of the server's own, and then a header the sender wrote
 * under the server's id stands on top.
 */
export function topAuthenticationResults(values: readonly string[], authservId: string): MailAuthentication | undefined {
  const top = values[0];
  return top === undefined ? undefined : authenticationResults(top, authservId);
}

/**
 * Whether the receiving server confirmed the mail's sender domain: DMARC passed for the domain of
 * its one From address. It confirms the domain only, not the address: anyone who may send for that
 * domain may write any address in it. A mail with several From addresses is not confirmed, since
 * DMARC speaks for one domain. `checks` unset (no result read) is never confirmed.
 */
export function senderConfirmed(from: readonly { address: string }[], checks: MailAuthentication | undefined): boolean {
  if (checks?.dmarcPassFrom === undefined || from.length !== 1) return false;
  return domainValue(from[0]!.address) === checks.dmarcPassFrom;
}

/**
 * Whether the receiving server confirmed who sent a list's mail: a DKIM signature that passed was
 * made by the list-id's own domain or a parent of it (`news.shop.example` by `shop.example`). A
 * public suffix (`co.uk`, which `twoLabelSuffixes` names) signs for no list: anyone can sign below
 * it. Not checked: whether the signature covers the `List-Id` header, and who else may sign for
 * that domain (a sending service that hosts many senders' lists under its own domain signs for
 * all of them). `checks` unset (no result read) is never confirmed.
 */
export function listConfirmed(listId: string | undefined, checks: MailAuthentication | undefined, twoLabelSuffixes: ReadonlySet<string>): boolean {
  if (listId === undefined || checks === undefined) return false;
  const list = listId.toLowerCase();
  return checks.dkimPassDomains.some((d) => !twoLabelSuffixes.has(d) && (list === d || list.endsWith(`.${d}`)));
}
