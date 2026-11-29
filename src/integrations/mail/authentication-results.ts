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
/** `method=result`, the method with an optional version (`dkim/1=pass`). */
const VERDICT = /^([a-z0-9-]+)(?:\/[0-9]+)?=([a-z]+)$/i;
/** `ptype.property=value`, as in `header.from=…`, `smtp.mailfrom=…`. */
const PROPERTY = /^([a-z0-9-]+\.[a-z0-9-]+)=(.+)$/i;
/** A property value: a domain, or an address with a plain local part (none quoted), or `@domain`. */
const PLAIN_VALUE = /^(?:[A-Za-z0-9._+-]*@)?[A-Za-z0-9.-]+$/;
/** A DKIM signature's value (`header.b`), which the server writes in base64. */
const SIGNATURE_VALUE = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * `text` with each comment (parenthesised) read as a space; `undefined` when a comment holds a
 * quote, a `;`, a backslash or a comment of its own, when a `)` stands outside a comment, or when a
 * comment is left open. A server copies text the sender chose into its comments (the envelope
 * sender in an SPF comment), and RFC 5322 reads a quote inside a comment as a plain character: a
 * sender's `"x);dkim=pass …;"@…` would close the comment and read as a result of its own.
 */
function withoutComments(text: string): string | undefined {
  let out = '';
  let inComment = false;
  for (const c of text) {
    if (inComment) {
      if (c === ')') { inComment = false; out += ' '; continue; }
      if (c === '"' || c === ';' || c === '\\' || c === '(') return undefined;
      continue;
    }
    if (c === '(') { inComment = true; continue; }
    if (c === ')') return undefined;
    out += c;
  }
  return inComment ? undefined : out;
}

/** A property value as a domain: `@` and a local part before it dropped. */
function domainValue(value: string): string | undefined {
  const domain = value.slice(value.lastIndexOf('@') + 1).toLowerCase().replace(/\.$/, '');
  return domain.length <= 253 && DOMAIN.test(domain) ? domain : undefined;
}

/**
 * One result (`dkim=pass header.i=@shop.example header.s=s1 header.b=AbCd`) as its method,
 * whether it passed, and its properties; `undefined` when any part of it is not of the plain form
 * a server writes. Which forms are read is a list of what is allowed, not of what is refused:
 * anything else, a quoted string among it, makes the whole value unread, since a server copies
 * text the sender chose into its properties (`smtp.mailfrom`, `header.i`). Servers do write some
 * of those forms for real mail (a quoted local part); such a mail is then not confirmed and goes
 * to the classifier, the safe direction.
 */
function readResult(result: string): { method: string; passed: boolean; props: Map<string, string> } | undefined {
  const [first, ...rest] = result.split(/[ \t\r\n]+/).filter((t) => t !== '');
  const verdict = VERDICT.exec(first ?? '');
  if (!verdict) return undefined;
  const props = new Map<string, string>();
  for (const token of rest) {
    const prop = PROPERTY.exec(token);
    if (!prop) return undefined;
    const key = prop[1]!.toLowerCase();
    const value = prop[2]!;
    if (!(key === 'header.b' ? SIGNATURE_VALUE : PLAIN_VALUE).test(value)) return undefined;
    // A property named twice is no clear statement: it counts as not there.
    props.set(key, props.has(key) ? '' : value);
  }
  return { method: verdict[1]!.toLowerCase(), passed: verdict[2]!.toLowerCase() === 'pass', props };
}

/**
 * The checks of one `Authentication-Results` value, when it names `authservId` as the server
 * that made them; `undefined` for a value from any other server, or one that is not of the plain
 * form `readResult` reads. A method with several results (two DKIM signatures) is read for each.
 */
export function authenticationResults(value: string, authservId: string): MailAuthentication | undefined {
  if (value.length > HEADER_MAX_CHARS) return undefined;
  const read = withoutComments(value);
  if (read === undefined) return undefined;
  const [head, ...parts] = read.split(';').map((p) => p.trim());
  // The authserv-id, then an optional version number.
  const [id, version, ...more] = (head ?? '').split(/[ \t\r\n]+/).filter((t) => t !== '');
  if (id === undefined || id.toLowerCase() !== authservId.toLowerCase()) return undefined;
  if ((version !== undefined && !/^[0-9]+$/.test(version)) || more.length > 0) return undefined;
  const results = parts.filter((p) => p !== '');
  // `none`: the server checked nothing.
  if (results.length === 1 && results[0]!.toLowerCase() === 'none') return { dmarcPassFrom: undefined, dkimPassDomains: [] };
  let dmarcPassFrom: string | undefined;
  let dmarcNotPassed = false;
  const dkimPassDomains: string[] = [];
  const dkimNotPassedDomains = new Set<string>();
  for (const text of results) {
    const result = readResult(text);
    if (result === undefined) return undefined;
    const { method, passed, props } = result;
    if (method === 'dmarc') {
      if (!passed) { dmarcNotPassed = true; continue; }
      const from = domainValue(props.get('header.from') ?? '');
      // Two DMARC passes for different domains say nothing about either.
      if (from !== undefined) dmarcPassFrom = dmarcPassFrom === undefined || dmarcPassFrom === from ? from : '';
    } else if (method === 'dkim') {
      const d = domainValue(props.get('header.d') ?? '') ?? domainValue(props.get('header.i') ?? '');
      if (d === undefined) continue;
      if (!passed) dkimNotPassedDomains.add(d);
      else if (!dkimPassDomains.includes(d)) dkimPassDomains.push(d);
    }
  }
  // Defence in depth: a server that reports DMARC as passed and as not passed, or a domain's
  // signature as passed and as not passed, makes no clear statement, and it counts as not passed.
  // DKIM is counted per domain: a list's mail often carries the author's signature broken by the
  // list (not passed) beside the list's own (passed), and the one says nothing about the other.
  return {
    dmarcPassFrom: dmarcPassFrom === '' || dmarcNotPassed ? undefined : dmarcPassFrom,
    dkimPassDomains: dkimPassDomains.filter((d) => !dkimNotPassedDomains.has(d)),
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
