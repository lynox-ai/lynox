/**
 * Whether a bulk run's target is a mail provider's API — the one question this module
 * answers, kept apart from every place that acts on the answer so it can be tested
 * without sending anything.
 *
 * Why bulk runs refuse these: a bulk run writes many targets once a human approved the
 * plan, with the stored credential of the host. A mail provider's settings are such
 * targets — an automatic reply, a forwarding rule — and so are Graph's calendar entries,
 * whose change Outlook announces to the attendees by mail. Writing them makes the
 * provider send mail on its own, outside the chat in which every outgoing mail is
 * confirmed one by one. A bulk run is the wrong tool for that, so it does not do it.
 *
 * The list names the mail APIs a bulk run refuses: Gmail on every Google host that
 * serves it, the legacy Outlook REST hosts, the mailbox and calendar resources of
 * Microsoft Graph, the mailbox APIs of Fastmail, Zoho Mail and Nylas, and the API hosts of
 * the sending services SendGrid, Mailgun, Postmark, Resend and Brevo. Graph also serves
 * files, chats and directories: a name that only means a mailbox is refused wherever it
 * stands, a name that also means something else only right after its owner (`me`,
 * `users/{id}`, `groups/{id}`). Fastmail and Zoho Mail are refused as a whole host, so their
 * contacts, calendars and organisation endpoints go with their mail: Zoho Mail has no contacts
 * endpoint, and its organisation endpoints change where mail goes (aliases, catch-all,
 * forwarding, blocked incoming mail) through the body sent to the same path. Nylas v3 is the
 * other way round: only its contacts are reachable, every other path on its hosts is refused.
 * Other services' calendars, shares and invitations are not in this list. Hosts and paths are
 * compared lower-cased and percent-decoded, so a spelling of a resource is that resource; the
 * Nylas contacts paths alone are matched on the path exactly as it is sent.
 */

/** Hosts refused as a whole: a mail API whose other endpoints go with it, or a service
 *  that sends mail. */
const MAIL_HOSTS: ReadonlySet<string> = new Set([
  // The legacy Outlook REST API: mail, and calendars whose changes send invitations.
  'outlook.office.com',
  'outlook.office365.com',
  // Mailbox APIs: each sends from a person's own mailbox. Zoho Mail answers on one host per
  // data centre, and Nylas's retired v2 API on two hosts, each as the provider documents it
  // (Nylas v3 is below). Fastmail's JMAP session hands out the URL every method is
  // sent to, and no Fastmail page names its host, so its API host and its JMAP host are
  // both refused; with one URL for every method, no path there is anything but mail.
  'api.fastmail.com',
  'jmap.fastmail.com',
  'mail.zoho.com',
  'mail.zoho.eu',
  'mail.zoho.in',
  'mail.zoho.com.au',
  'mail.zoho.jp',
  'mail.zoho.com.cn',
  'mail.zoho.ae',
  'mail.zoho.sa',
  'mail.zohocloud.ca',
  'api.nylas.com',
  'ireland.api.nylas.com',
  // Sending services, each host as its provider documents it. Every write on these can make
  // the service send mail (a message, a campaign, a scheduled batch), so the whole host is
  // refused; their account and contact endpoints go with it.
  'api.sendgrid.com',
  'api.eu.sendgrid.com',
  'api.mailgun.net',
  'api.eu.mailgun.net',
  'api.postmarkapp.com',
  'api.resend.com',
  'api.brevo.com',
  // Brevo's former name; the host still answers, and older examples still use it.
  'api.sendinblue.com',
]);

/** Nylas v3, its US and its EU host. Under a grant it serves mail, drafts, calendars,
 *  scheduling and templates, which send mail or invite, and contacts, which do not. */
const NYLAS_V3_HOSTS: ReadonlySet<string> = new Set(['api.us.nylas.com', 'api.eu.nylas.com']);

/** A segment of a Nylas path as it is sent: letters, digits and `-._~@+`, no escape. A grant
 *  is named by its id or by an email address. */
const NYLAS_SEGMENT = /^[A-Za-z0-9\-._~@+]+$/;

/**
 * Whether a Nylas v3 path is a grant's contacts: `/v3/grants/{grant}/contacts` or a path
 * under it (`/contacts/{id}`, `/contacts/groups`). It is read as the request sends it, after
 * the URL parser has resolved `.` and `..` (spelled `%2e` too, when that is the whole
 * segment): an escape left inside a segment (`g1%2Fcontacts`, `contacts%2e`), an empty
 * segment, a segment of only dots or a name in other case is not a contacts path, so a
 * spelling the provider might read as something else is refused, never let through. An id
 * with other characters (`=`, an escape) is refused too, which costs a write, never lets one
 * through. One trailing slash is allowed.
 */
function isNylasContactsPath(pathname: string): boolean {
  const trimmed = pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
  const segments = trimmed.split('/').slice(1);
  if (!trimmed.startsWith('/') || segments.some((seg) => !NYLAS_SEGMENT.test(seg) || /^\.+$/.test(seg))) return false;
  return segments.length >= 4 && segments[0] === 'v3' && segments[1] === 'grants' && segments[3] === 'contacts';
}

/** Google hosts are `<label>.googleapis.com`; Gmail answers under these first labels
 *  (`gmail.mtls.googleapis.com` included) and under a `/gmail` path on any of them. */
const GOOGLE_GMAIL_LABELS: ReadonlySet<string> = new Set(['gmail', 'content-gmail']);
const GOOGLE_GMAIL_PREFIXES: readonly (readonly string[])[] = [['gmail'], ['upload', 'gmail'], ['batch', 'gmail']];

/** Microsoft Graph, in each of its national clouds. */
const GRAPH_HOSTS: ReadonlySet<string> = new Set([
  'graph.microsoft.com',
  'graph.microsoft.us',
  'dod-graph.microsoft.us',
  'microsoftgraph.chinacloudapi.cn',
]);
/** Graph segment names that only ever mean a mailbox, refused wherever they stand:
 *  folders (inbox rules live under them), sending, the mailbox's settings (the automatic
 *  reply) and its focused-inbox overrides — and `$batch`, which carries other requests in
 *  its body. */
const GRAPH_MAIL_ANYWHERE: ReadonlySet<string> = new Set([
  'mailfolders',
  'sendmail',
  'mailboxsettings',
  'inferenceclassification',
  '$batch',
]);
/** Graph names that are a mailbox or calendar only right after their owner — `messages`
 *  is also a Teams chat's, a drive may hold a folder called `events`: messages, calendar
 *  entries (an organiser's change mails the attendees) and a group's conversations. */
const GRAPH_MAIL_RESOURCES: ReadonlySet<string> = new Set([
  'messages',
  'events',
  'calendar',
  'calendars',
  'calendarview',
  'calendargroups',
  'threads',
  'conversations',
]);

/** A path segment: its name without an OData key or a `microsoft.graph.` namespace, and
 *  whether it carried either (`users('id')`; a cast or a qualified action). */
interface Segment { name: string; keyed: boolean; qualified: boolean }

/**
 * Path segments, lower-cased and percent-decoded one by one — a malformed escape spoils only
 * its own segment — and split again after decoding, so an encoded `/` is a separator.
 * OData key syntax is cut off (`mailFolders('inbox')` is `mailfolders`, keyed), and so is
 * the `microsoft.graph.` namespace (`microsoft.graph.sendMail` is `sendmail`, qualified).
 */
function segmentsOf(pathname: string): Segment[] {
  return pathname.split('/').flatMap((raw) => {
    let decoded: string;
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      decoded = raw;
    }
    return decoded.toLowerCase().split('/');
  }).filter((s) => s !== '').map((s) => {
    const bare = s.replace(/\(.*$/, '');
    const qualified = bare.startsWith('microsoft.graph.');
    return { name: qualified ? bare.slice('microsoft.graph.'.length) : bare, keyed: s.includes('('), qualified };
  });
}

/** The resource after the owner starting at `i`: `me`, or `users` / `groups` and an id
 *  (or `users('id')`), with casts (`microsoft.graph.user`) skipped. Null when no owner. */
function resourceAfterOwner(segments: readonly Segment[], i: number): string | null {
  const owner = segments[i];
  if (owner === undefined) return null;
  if (owner.name === 'me') i += 1;
  else if (owner.name === 'users' || owner.name === 'groups') i += owner.keyed ? 1 : 2;
  else return null;
  while (segments[i]?.qualified === true && !GRAPH_MAIL_RESOURCES.has(segments[i]!.name)) i += 1;
  return segments[i]?.name ?? null;
}

/**
 * Whether a Graph path addresses a mailbox or calendar resource: the resource after the
 * first owner in the path. Graph puts the owner first, or right after the version; reading
 * the first one wherever it stands also catches a segment placed before it. It can mistake
 * a drive folder called `me` for an owner; that refuses a write it need not, never the reverse.
 */
function graphMailResource(segments: readonly Segment[]): boolean {
  const first = segments.findIndex((x) => x.name === 'me' || x.name === 'users' || x.name === 'groups');
  if (first < 0) return false;
  const resource = resourceAfterOwner(segments, first);
  return resource !== null && GRAPH_MAIL_RESOURCES.has(resource);
}

/**
 * True when `url` addresses a mail provider's API as listed above. A value that is not an
 * absolute URL is not a target this answers for and returns false — the run's own URL
 * check refuses it before this matters.
 */
export function isMailProviderTarget(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  if (MAIL_HOSTS.has(host)) return true;
  if (NYLAS_V3_HOSTS.has(host)) return !isNylasContactsPath(parsed.pathname);
  const segments = segmentsOf(parsed.pathname);
  if (host === 'googleapis.com' || host.endsWith('.googleapis.com')) {
    if (GOOGLE_GMAIL_LABELS.has(host.split('.')[0]!)) return true;
    return GOOGLE_GMAIL_PREFIXES.some((prefix) => prefix.every((p, i) => segments[i]?.name === p));
  }
  if (GRAPH_HOSTS.has(host)) {
    if (segments.some((seg) => GRAPH_MAIL_ANYWHERE.has(seg.name))) return true;
    return graphMailResource(segments);
  }
  return false;
}
