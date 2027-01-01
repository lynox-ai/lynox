// What the receiving server found when it checked a mail's sender (RFC 8601
// `Authentication-Results`). Every other header of a mail is written by its sender, and so can a
// header named `Authentication-Results` be: only the one the receiving server itself put on top,
// under its own authserv-id, says anything. A provider whose receiving server is known reads that
// one; a provider that cannot tell it from a forged one reads none.

/** The sender checks a mail passed at its receiving server, as far as they decide a rule. */
export interface MailAuthentication {
  /** The From domain DMARC passed for (`header.from`), lower case; unset when DMARC did not pass. */
  readonly dmarcPassFrom: string | undefined;
}

/** A header value longer than this is not read: the sender adds to the server's checks' length. */
const HEADER_MAX_CHARS = 8192;
const DOMAIN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;
/** `method=result`, the method with an optional version (`dkim/1=pass`). */
const VERDICT = /^([a-z0-9-]+)(?:\/[0-9]+)?=([a-z]+)$/i;
/** `ptype.property=value`, as in `header.from=…`, `smtp.mailfrom=…`. */
const PROPERTY = /^([a-z0-9-]+\.[a-z0-9-]+)=(.+)$/i;
/**
 * A property value: a domain, or an address with a plain local part (none quoted), or `@domain`.
 * An envelope sender with `=` in its local part, as sending services write for bounces
 * (`bounces+123-user=example.com@em.shop.example`), is not of this form: such a mail's whole value
 * is not read, and its sender is not confirmed.
 */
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
 * form `readResult` reads. Every result is checked for its form; what is read of them is DMARC.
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
  if (results.length === 1 && results[0]!.toLowerCase() === 'none') return { dmarcPassFrom: undefined };
  let dmarcPassFrom: string | undefined;
  let dmarcNotPassed = false;
  for (const text of results) {
    const result = readResult(text);
    if (result === undefined) return undefined;
    const { method, passed, props } = result;
    if (method !== 'dmarc') continue;
    if (!passed) { dmarcNotPassed = true; continue; }
    const from = domainValue(props.get('header.from') ?? '');
    // Two DMARC passes for different domains say nothing about either.
    if (from !== undefined) dmarcPassFrom = dmarcPassFrom === undefined || dmarcPassFrom === from ? from : '';
  }
  // Defence in depth: a server that reports DMARC as passed and as not passed makes no clear
  // statement, and it counts as not passed.
  return { dmarcPassFrom: dmarcPassFrom === '' || dmarcNotPassed ? undefined : dmarcPassFrom };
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

/** What the receiving server's checks say about a mail's sender, as a card names it. */
export type SenderCheck = 'confirmed' | 'unconfirmed' | 'uncheckable';

/**
 * The sender check as one of three states: `confirmed` when `senderConfirmed` holds, `uncheckable`
 * when no result of the receiving server was read (`checks` unset: a provider that reads none, a
 * missing header or one from another server), and `unconfirmed` when a result was read and does not
 * confirm the From domain. A missing result is never `confirmed`.
 */
export function senderCheck(from: readonly { address: string }[], checks: MailAuthentication | undefined): SenderCheck {
  if (checks === undefined) return 'uncheckable';
  return senderConfirmed(from, checks) ? 'confirmed' : 'unconfirmed';
}

/**
 * The sender check as the model reads it, beside a mail's header block: lynox's own sentence,
 * never the mail's text. `confirmed` says what it confirms, the domain and not the address.
 */
export function senderCheckLine(check: SenderCheck): string {
  switch (check) {
    case 'confirmed': return 'Sender check: confirmed (the receiving server passed DMARC for the domain of the one From address). It confirms the domain, not the address.';
    case 'unconfirmed': return 'Sender check: not confirmed (the receiving server\'s result does not confirm the domain of the From address).';
    case 'uncheckable': return 'Sender check: not checkable (no result of the receiving server was read for this mail).';
  }
}
