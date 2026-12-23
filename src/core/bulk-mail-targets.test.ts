import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { OWNER_PRINCIPAL } from './request-principal.js';

vi.mock('node:dns/promises', () => ({
  default: { lookup: vi.fn() },
}));

import dns from 'node:dns/promises';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { isMailProviderTarget } from './bulk-mail-targets.js';
import { EngineDb } from './engine-db.js';
import { BulkLedger, contractWritesMail } from './bulk-ledger.js';
import { externalClient, externalWriter, mintBulkContract, planExternal, type ExternalPlanned } from './bulk-external.js';
import { BulkWriterHalt } from './bulk-apply.js';
import { setPinnedTransportForTests, type PinnedTransportInput } from './network-guard.js';
import { createToolContext } from './tool-context.js';
import { detectSecretInContent } from '../tools/builtin/http.js';
import { normalizeWritePath } from './outbound-write.js';
import { approvedRunContract } from '../../tests/helpers/contract-brands.js';

/**
 * A bulk run never writes to a mail provider's API: the predicate on its own, and each
 * place that acts on it — planning, approving and resuming, and the request itself.
 */

const GMAIL_VACATION = 'https://gmail.googleapis.com/gmail/v1/users/me/settings/vacation';
const SHOP = 'shop.example.com';
const shopUrl = (i: number): string => `https://${SHOP}/products/${String(i)}`;

describe('isMailProviderTarget', () => {
  it.each([
    GMAIL_VACATION,
    'https://gmail.googleapis.com/gmail/v1/users/me/settings/forwardingAddresses/x',
    'https://www.googleapis.com/gmail/v1/users/me/settings/vacation',
    'https://www.googleapis.com/upload/gmail/v1/users/me/messages',
    'https://www.googleapis.com/batch/gmail/v1',
    'https://content-gmail.googleapis.com/gmail/v1/users/me/settings/vacation',
    'https://gmail.mtls.googleapis.com/gmail/v1/users/me/settings/vacation',
    'https://content.googleapis.com/gmail/v1/users/me/settings/vacation',
    'https://graph.microsoft.com/v1.0/me/events/1',
    'https://graph.microsoft.com/v1.0/me/calendars/abc/events/1',
    'https://graph.microsoft.com/v1.0/groups/g1/threads/t1',
    "https://graph.microsoft.com/v1.0/me/mailFolders('inbox')/messageRules",
    "https://graph.microsoft.com/v1.0/users('abc')/mailboxSettings",
    "https://graph.microsoft.com/v1.0/users('abc')/sendMail",
    "https://graph.microsoft.com/v1.0/users('abc')/messages/1",
    'https://graph.microsoft.com/v1.0/users/abc/microsoft.graph.user/mailboxSettings',
    'https://graph.microsoft.com/v1.0/users/abc/microsoft.graph.user/events/1',
    'https://graph.microsoft.com/v1.0/users/me/messages/1',
    'https://graph.microsoft.com/v1.0/$batch',
    'https://graph.microsoft.com/v1.0/me/microsoft.graph.sendMail',
    'https://graph.microsoft.com/v1.0/users/abc/microsoft.graph.sendMail',
    'https://graph.microsoft.com/v1.0/tenant.onmicrosoft.com/users/abc/messages/1',
    'https://graph.microsoft.com/v1.0/contoso.com/me/events/1',
    'https://graph.microsoft.com/v1.0/me/mailboxSettings',
    'https://graph.microsoft.com/v1.0/users/abc/messages/xyz',
    'https://graph.microsoft.com/beta/me/mailFolders/inbox/messageRules/1',
    'https://graph.microsoft.com/v1.0/me/sendMail',
    'https://graph.microsoft.us/v1.0/me/mailboxSettings',
    'https://outlook.office.com/api/v2.0/me/messages/1',
  ])('refuses %s', (url) => {
    expect(isMailProviderTarget(url)).toBe(true);
  });

  it('refuses every path on a host that is Gmail\'s own, not only the /gmail ones', () => {
    expect(isMailProviderTarget('https://gmail.googleapis.com/v2/users/me/settings/vacation')).toBe(true);
    expect(isMailProviderTarget('https://content-gmail.googleapis.com/users/me/settings/vacation')).toBe(true);
    // The /gmail prefix alone decides on a shared host: the same path there is not Gmail.
    expect(isMailProviderTarget('https://www.googleapis.com/v2/users/me/settings/vacation')).toBe(false);
  });

  it('reads the first owner in the path, and accepts refusing a drive folder that is called one', () => {
    // Deliberate: a folder named `me` reads as an owner. It refuses a write it need not,
    // which is the direction this check may err in.
    expect(isMailProviderTarget('https://graph.microsoft.com/v1.0/drives/d/root:/me/events/x.xlsx:')).toBe(true);
  });

  it('reads a spelling of the same resource as that resource', () => {
    expect(isMailProviderTarget('https://GMAIL.googleapis.com./gmail/v1/users/me/settings/vacation')).toBe(true);
    expect(isMailProviderTarget('https://graph.microsoft.com/v1.0/me/MailboxSettings')).toBe(true);
    expect(isMailProviderTarget('https://graph.microsoft.com/v1.0/me/%6DailboxSettings')).toBe(true);
    expect(isMailProviderTarget('https://www.googleapis.com/GMAIL/v1/users/me/settings/vacation')).toBe(true);
    // An encoded slash is a separator: decoded before the path is split.
    expect(isMailProviderTarget('https://www.googleapis.com/gmail%2Fv1/users/me/settings/vacation')).toBe(true);
    expect(isMailProviderTarget('https://graph.microsoft.com/v1.0/me%2FmailboxSettings')).toBe(true);
    // A malformed escape spoils only its own segment, not the decoding of the others.
    expect(isMailProviderTarget('https://graph.microsoft.com/v1.0/me/%6DailboxSettings/x%ZZ')).toBe(true);
  });

  // One witness per sending-service host, each on the send path its provider documents.
  it.each([
    'https://api.sendgrid.com/v3/mail/send',
    'https://api.eu.sendgrid.com/v3/mail/send',
    'https://api.mailgun.net/v3/mg.example.com/messages',
    'https://api.eu.mailgun.net/v3/mg.example.com/messages',
    'https://api.postmarkapp.com/email',
    'https://api.resend.com/emails',
    'https://api.brevo.com/v3/smtp/email',
    'https://api.sendinblue.com/v3/smtp/email',
  ])('refuses the sending service at %s', (url) => {
    expect(isMailProviderTarget(url)).toBe(true);
  });

  // One witness per mailbox API host. Zoho and Nylas on the send path each documents; for
  // Fastmail, whose session hands out the method URL at run time, on each host it may be.
  it.each([
    'https://api.fastmail.com/jmap/api/',
    'https://api.fastmail.com/jmap/session',
    'https://jmap.fastmail.com/jmap/api/',
    'https://mail.zoho.com/api/accounts/1/messages',
    'https://mail.zoho.eu/api/accounts/1/messages',
    'https://mail.zoho.in/api/accounts/1/messages',
    'https://mail.zoho.com.au/api/accounts/1/messages',
    'https://mail.zoho.jp/api/accounts/1/messages',
    'https://mail.zoho.com.cn/api/accounts/1/messages',
    'https://mail.zoho.ae/api/accounts/1/messages',
    'https://mail.zoho.sa/api/accounts/1/messages',
    'https://mail.zohocloud.ca/api/accounts/1/messages',
    'https://api.us.nylas.com/v3/grants/g1/messages/send',
    'https://api.eu.nylas.com/v3/grants/g1/messages/send',
    'https://api.nylas.com/send',
    'https://ireland.api.nylas.com/send',
  ])('refuses the mailbox API at %s', (url) => {
    expect(isMailProviderTarget(url)).toBe(true);
  });

  it.each([
    'https://www.fastmail.com/dev/',
    'https://accounts.zoho.com/oauth/v2/token',
    'https://www.zohoapis.com/crm/v2/Leads',
    'https://developer.nylas.com/docs/',
    'https://api.fastmail.com.example.com/jmap/api/',
  ])('leaves %s alone, which is not a mailbox API host', (url) => {
    expect(isMailProviderTarget(url)).toBe(false);
  });

  // Zoho Mail as a whole host, not its mail paths: an organisation's users go with it (their
  // aliases, forwarding and incoming mail are set through the same paths). Nylas's retired v2
  // hosts as a whole too, even on a path that would be contacts on v3.
  it.each([
    'https://mail.zoho.eu/api/organization/1/accounts',
    'https://api.nylas.com/v3/grants/g1/contacts',
    'https://ireland.api.nylas.com/contacts',
  ])('refuses %s, which is on a mailbox API host refused whole', (url) => {
    expect(isMailProviderTarget(url)).toBe(true);
  });

  describe('Nylas v3: a grant\'s contacts are reachable, nothing else on its hosts', () => {
    it.each([
      'https://api.us.nylas.com/v3/grants/g1/contacts',
      'https://api.eu.nylas.com/v3/grants/g1/contacts',
      'https://api.us.nylas.com/v3/grants/g1/contacts/c-42',
      'https://api.us.nylas.com/v3/grants/g1/contacts/groups',
      'https://api.us.nylas.com/v3/grants/me@example.com/contacts',
      'https://api.us.nylas.com/v3/grants/g1/contacts/',
      'https://API.US.Nylas.com./v3/grants/g1/contacts',
      'https://api.us.nylas.com/v3/grants/g1/contacts?limit=50&page_token=x',
      'https://api.us.nylas.com/v3/grants/g1/contacts#messages',
      // The URL parser resolves `.` and `..` before the path is sent; the result is contacts.
      'https://api.us.nylas.com/v3/grants/g1/messages/../contacts',
      'https://api.us.nylas.com/v3/grants/g1/./contacts',
      'https://api.us.nylas.com/v3/grants/g1/messages/%2e%2E/contacts',
      // Port and user info are not part of the path; a tab is dropped by the parser.
      'https://u@api.us.nylas.com:8443/v3/grants/g1/contacts',
      'https://api.us.nylas.com/v3/grants/g1/con\ttacts',
    ])('leaves %s alone, a contacts path as sent', (url) => {
      expect(isMailProviderTarget(url)).toBe(false);
    });

    // What can send mail or an invitation under a grant, and a path the list does not know.
    it.each([
      'https://api.us.nylas.com/v3/grants/g1/messages',
      'https://api.us.nylas.com/v3/grants/g1/messages/send',
      'https://api.eu.nylas.com/v3/grants/g1/drafts',
      'https://api.us.nylas.com/v3/grants/g1/drafts/d1',
      'https://api.us.nylas.com/v3/grants/g1/events?calendar_id=primary',
      'https://api.us.nylas.com/v3/grants/g1/calendars',
      'https://api.us.nylas.com/v3/grants/g1/threads/t1',
      'https://api.us.nylas.com/v3/grants/g1/folders',
      'https://api.us.nylas.com/v3/grants/g1/unknown-resource',
      'https://api.us.nylas.com/v3/grants/g1',
      'https://api.us.nylas.com/v3/grants',
      'https://api.us.nylas.com/v3/scheduling/bookings',
      'https://api.us.nylas.com/v3/webhooks',
      'https://api.us.nylas.com/',
      'https://api.us.nylas.com/v3/grants/g1/contacts/../messages',
    ])('refuses %s', (url) => {
      expect(isMailProviderTarget(url)).toBe(true);
    });

    // Each spelling the provider might read as another path is refused, not let through.
    it.each([
      ['an encoded slash', 'https://api.us.nylas.com/v3/grants/g1%2Fmessages%2F..%2F/contacts'],
      ['an encoded slash inside contacts', 'https://api.us.nylas.com/v3/grants/g1/contacts%2F..%2F..%2Fmessages'],
      ['an encoded dot segment, resolved before the match', 'https://api.us.nylas.com/v3/grants/g1/contacts/%2e%2e/messages'],
      ['an escape inside a segment', 'https://api.us.nylas.com/v3/grants/g1/contacts%2e'],
      ['port and user info', 'https://u:p@api.us.nylas.com:8443/v3/grants/g1/messages'],
      ['a tab or a line break in the path', 'https://api.us.nylas.com/v3/grants/g1/con\ntacts/../messages'],
      ['a segment of only dots', 'https://api.us.nylas.com/v3/grants/.../contacts'],
      ['a double slash', 'https://api.us.nylas.com/v3/grants//contacts/messages'],
      ['a double slash before the grant', 'https://api.us.nylas.com/v3//grants/g1/contacts'],
      ['upper case', 'https://api.us.nylas.com/v3/grants/g1/CONTACTS'],
      ['upper case in the version', 'https://api.us.nylas.com/V3/grants/g1/contacts'],
      ['contacts as the prefix of another segment', 'https://api.us.nylas.com/v3/grants/g1/contactsX'],
      ['contacts as the prefix of a hyphenated segment', 'https://api.us.nylas.com/v3/grants/g1/contacts-sync'],
      ['contacts as the grant', 'https://api.us.nylas.com/v3/grants/contacts/messages'],
      ['a grant that ends in an encoded /contacts', 'https://api.us.nylas.com/v3/grants/g1%2Fcontacts/messages'],
      ['contacts under something other than a grant', 'https://api.us.nylas.com/v3/connectors/google/contacts'],
      ['contacts after the resource', 'https://api.us.nylas.com/v3/grants/g1/messages/contacts'],
      ['contacts in the query', 'https://api.us.nylas.com/v3/grants/g1/messages?next=/v3/grants/g1/contacts'],
      ['contacts in the fragment', 'https://api.us.nylas.com/v3/grants/g1/messages#/contacts'],
      ['a backslash', 'https://api.us.nylas.com/v3/grants/g1/messages\\contacts'],
    ])('refuses %s', (_form, url) => {
      expect(isMailProviderTarget(url)).toBe(true);
    });
  });

  // A host with trailing dots names the same host; one dot or several.
  it.each([
    'https://api.fastmail.com./jmap/api/',
    'https://api.fastmail.com../jmap/api/',
    'https://api.sendgrid.com.../v3/mail/send',
    'https://gmail.googleapis.com../gmail/v1/users/me/messages/send',
    'https://graph.microsoft.com../v1.0/me/sendMail',
  ])('refuses %s, spelled with trailing dots', (url) => {
    expect(isMailProviderTarget(url)).toBe(true);
  });

  it('refuses every path on a sending service, in any spelling of its host', () => {
    expect(isMailProviderTarget('https://api.sendgrid.com/v3/marketing/singlesends/1/schedule')).toBe(true);
    expect(isMailProviderTarget('https://API.Resend.com./emails/batch')).toBe(true);
  });

  it.each([
    'https://sendgrid.com/v3/mail/send',
    'https://docs.sendgrid.com/v3/mail/send',
    'https://api.sendgrid.com.example.com/v3/mail/send',
    'https://mailgun.net/v3/mg.example.com/messages',
    'https://resend.com/emails',
  ])('leaves %s alone, which is not a sending service\'s API host', (url) => {
    expect(isMailProviderTarget(url)).toBe(false);
  });

  it.each([
    shopUrl(0),
    'https://www.googleapis.com/drive/v3/files/1',
    'https://www.googleapis.com/calendar/v3/calendars/primary',
    'https://graph.microsoft.com/v1.0/me/drive/items/1',
    'https://graph.microsoft.com/v1.0/me/drive/root:/messages/a.xlsx:',
    "https://graph.microsoft.com/v1.0/users('abc')/drive/items/1",
    'https://graph.microsoft.com/v1.0/users/x/joinedTeams/t/channels/c/messages/m',
    'https://www.googleapis.com/batch/drive/v3',
    'https://storage.googleapis.com/batch/storage/v1',
    'https://graph.microsoft.com/v1.0/teams/t1/channels/c1/messages/m1',
    'https://graph.microsoft.com/v1.0/me',
    'https://api.example.com/gmail/settings',
    'not a url',
  ])('leaves %s alone', (url) => {
    expect(isMailProviderTarget(url)).toBe(false);
  });
});

describe('planning, approving and writing a bulk run to a mail API', () => {
  let dir: string;
  let engineDb: EngineDb;
  let ledger: BulkLedger;
  let requests: { method: string; url: string }[];
  let restore: () => void;

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'lynox-bulk-mail-')));
    engineDb = new EngineDb(join(dir, 'engine.db'), 'test-vault-key');
    ledger = new BulkLedger(engineDb, null);
    requests = [];
    vi.mocked(dns.lookup).mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as unknown as Awaited<ReturnType<typeof dns.lookup>>);
    restore = setPinnedTransportForTests(async (input: PinnedTransportInput) => {
      requests.push({ method: input.method, url: input.url });
      return input.method === 'GET'
        ? new Response(JSON.stringify({ enableAutoReply: false, price: '1.00' }), { status: 200 })
        : new Response(null, { status: 204 });
    });
  });

  afterEach(() => {
    restore();
    engineDb.close();
    rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  const client = (host: string, keys: string[], method: 'PATCH' | 'PUT' | 'POST' = 'PATCH') => externalClient({
    contract: approvedRunContract(mintBulkContract(host, keys, method)),
    hostPolicy: createToolContext({}),
    ackHosts: undefined,
    attach: async (_u, headers) => { headers['authorization'] = 'Bearer fixture'; return { id: 'fixture', grantId: 'grant-1' }; },
    rateLimit: () => null,
    rateLimitFreesInMs: () => null,
    scan: detectSecretInContent,
    connectedAccount: () => false,
    recordRead: null,
  });

  it('plans a mail API target as invalid, and a target on another host as a target', () => {
    const planned = planExternal([{ target: GMAIL_VACATION, after: { enableAutoReply: true } }], 'gmail.googleapis.com', detectSecretInContent);
    expect(planned).toEqual([{ key: GMAIL_VACATION, invalid: 'mail_api' }]);
    const shop = planExternal([{ target: shopUrl(0), after: { price: '2' } }], SHOP, detectSecretInContent);
    expect(shop).toEqual([{ key: shopUrl(0), after: { price: '2' } }]);
  });

  it('sends nothing to a mail API, even under a contract that grants it, and halts the writer', async () => {
    const c = client('gmail.googleapis.com', [GMAIL_VACATION], 'PUT');
    expect(await c.write(GMAIL_VACATION, 'PUT', { enableAutoReply: true })).toEqual({ kind: 'blocked' });
    expect(await c.get(GMAIL_VACATION)).toEqual({ kind: 'blocked' });
    const writer = externalWriter(c, { method: 'PUT', sleep: async () => {} });
    await expect(writer.write(GMAIL_VACATION, { absent: false, value: { enableAutoReply: true } })).rejects.toBeInstanceOf(BulkWriterHalt);
    expect(requests).toEqual([]);
  });

  it('(270, 13k) sends nothing to a path of the outbound-effect table, even under a contract that grants it', async () => {
    const send = 'https://api.bexio.com/2.0/kb_invoice/1/send';
    const contact = 'https://api.bexio.com/2.0/contact/1';
    const c = client('api.bexio.com', [send, contact], 'PUT');
    expect(await c.write(send, 'PUT', { x: 1 })).toEqual({ kind: 'not_granted' });
    expect(requests).toEqual([]);
    // The control: the same contract reaches the transport for a path outside the table.
    expect(await c.write(contact, 'PUT', { x: 1 })).toEqual({ kind: 'ok', value: undefined });
    expect(requests).toEqual([{ method: 'PUT', url: contact }]);
  });

  // 016: on an ordinary resource path the VALUE of a field sets off the effect (an order's status
  // mails its customer, an order's repetition invoices it again); the request is never sent, whichever
  // source planned it, and an undo writing such a field back is refused the same way.
  it('(016) sends nothing that sets a field of the outbound-effect field table, even under a contract that grants it', async () => {
    const order = 'https://shop.example.com/wp-json/wc/v3/orders/5';
    // An ordinary resource path: the path table does not name it, only the field table holds it.
    const repetition = 'https://api.bexio.com/2.0/kb_order/4/repetition';
    const woo = client('shop.example.com', [order], 'PUT');
    expect(await woo.write(order, 'PUT', { status: 'completed' })).toEqual({ kind: 'not_granted' });
    const bexio = client('api.bexio.com', [repetition], 'POST');
    expect(await bexio.write(repetition, 'POST', { interval: 'monthly' })).toEqual({ kind: 'not_granted' });
    expect(requests).toEqual([]);
    // The controls: a field off the table reaches the transport, and so does reading the target.
    expect(await woo.write(order, 'PUT', { transaction_id: 'x' })).toEqual({ kind: 'ok', value: undefined });
    expect(await woo.get(order)).toMatchObject({ kind: 'ok' });
    expect(await bexio.get(repetition), 'reading a repetition sets nothing off').toMatchObject({ kind: 'ok' });
    expect(requests.map((r) => r.method)).toEqual(['PUT', 'GET', 'GET']);
  });

  it('(016) plans a target whose after-state sets such a field as invalid, and the same field elsewhere as a target', () => {
    const order = 'https://shop.example.com/wp-json/wc/v3/orders/5';
    const product = 'https://shop.example.com/wp-json/wc/v3/products/5';
    expect(planExternal([{ target: order, after: { status: 'completed' } }], 'shop.example.com', detectSecretInContent))
      .toEqual([{ key: order, invalid: 'effect_field' }]);
    expect(planExternal([{ target: product, after: { status: 'draft' } }], 'shop.example.com', detectSecretInContent))
      .toEqual([{ key: product, after: { status: 'draft' } }]);
  });

  // A server may read a path that does not normalize cleanly as a route no table here saw:
  // WordPress decodes once more on one rewrite branch, and its route `$` matches before a
  // trailing newline. Such a target is never planned, so it is never in a run's contract.
  it.each([
    'https://shop.example.com/wp-json/wc/v3/orders/5%0A',
    'https://shop.example.com/wp%2Djson/wc/v3/orders/%2535',
    'https://shop.example.com/wp-json/wc/v3/orders%252F5',
    'https://shop.example.com/wp-json/wc/v3/products/%C3%BC',
  ])('(016) plans %s as a bad address', (target) => {
    expect(planExternal([{ target, after: { name: 'x' } }], 'shop.example.com', detectSecretInContent))
      .toEqual([{ key: target, invalid: 'bad_url' }]);
  });

  // WordPress rewrites the path into `index.php?rest_route=/…` and parses that as a query: an
  // `&`, `=`, `+` or `;` in the path is structure there, so the route it dispatches is not the
  // one planned. Only unreserved characters and `/` are planned, decoded or not.
  it.each([
    'https://shop.example.com/wp-json/wc/v3/orders/5&x',
    'https://shop.example.com/wp-json/wc/v3/products/5&rest_route=/wc/v3/orders/5',
    'https://shop.example.com/wp-json/wc/v3/products/5%26rest_route=/wc/v3/orders/5',
    'https://shop.example.com/wp-json/wc/v3/products/5+1',
    'https://shop.example.com/wp-json/wc/v3/products/5=1',
    'https://shop.example.com/wp-json/wc/v3/products/5;x',
  ])('(016) plans %s, whose path a query parser splits, as a bad address', (target) => {
    expect(normalizeWritePath(new URL(target).pathname).ambiguous).toBe(false);
    expect(planExternal([{ target, after: { name: 'x' } }], 'shop.example.com', detectSecretInContent))
      .toEqual([{ key: target, invalid: 'bad_url' }]);
  });

  it.each([
    ['graph.microsoft.com', 'https://graph.microsoft.com/v1.0/me/drive/root:/a.xlsx:'],
    ['graph.microsoft.com', "https://graph.microsoft.com/v1.0/users('abc')/drive/items/1"],
    ['graph.microsoft.com', 'https://graph.microsoft.com/v1.0/users/a@b.example/drive/items/1'],
    ['sheets.googleapis.com', 'https://sheets.googleapis.com/v4/spreadsheets/s1/values/Sheet1!A1:B2'],
  ])('(016) still plans a %s path whose sub-delimiters a query parser keeps', (host, target) => {
    expect(planExternal([{ target, after: { name: 'x' } }], host, detectSecretInContent))
      .toEqual([{ key: new URL(target).toString(), after: { name: 'x' } }]);
  });

  it('(270) sends nothing whose address raises the verb with ?_method= (the minted contract names paths, never a query)', async () => {
    const raised = 'https://shop.example.test/items/1?_method=DELETE';
    const c = client('shop.example.test', [raised], 'PATCH');
    expect(await c.write(raised, 'PATCH', { x: 1 })).toEqual({ kind: 'not_granted' });
    expect(await c.get(raised)).toEqual({ kind: 'not_granted' });
    expect(requests).toEqual([]);
  });

  it('sends nothing whose record carries a top-level `_method` that raises the verb; a nested one is data', async () => {
    const item = 'https://shop.example.test/items/1';
    const c = client('shop.example.test', [item], 'POST');
    expect(await c.write(item, 'POST', { _method: 'DELETE', x: 1 })).toEqual({ kind: 'not_granted' });
    expect(await c.write(item, 'POST', { _method: 'Looks safe', x: 1 }), 'an override that is not a method').toEqual({ kind: 'not_granted' });
    expect(requests).toEqual([]);
    // The control: the same field one level down is not an override, and the write goes out.
    expect(await c.write(item, 'POST', { meta: { _method: 'DELETE' }, x: 1 })).toEqual({ kind: 'ok', value: undefined });
    expect(requests).toEqual([{ method: 'POST', url: item }]);
  });

  it('still writes a non-mail path on the same Google host that serves Gmail', async () => {
    const drive = 'https://www.googleapis.com/drive/v3/files/1';
    const gmail = 'https://www.googleapis.com/gmail/v1/users/me/settings/vacation';
    const c = client('www.googleapis.com', [drive, gmail], 'PATCH');
    expect(await c.write(gmail, 'PATCH', { enableAutoReply: true })).toEqual({ kind: 'blocked' });
    expect(requests).toEqual([]);
    // The control: the same client, host and policy reach the transport for the drive file.
    expect(await c.write(drive, 'PATCH', { name: 'x' })).toEqual({ kind: 'ok', value: undefined });
    expect(requests).toEqual([{ method: 'PATCH', url: drive }]);
  });

  it('still writes to a host that is not a mail API', async () => {
    const c = client(SHOP, [shopUrl(0)]);
    expect(await c.write(shopUrl(0), 'PATCH', { price: '2' })).toEqual({ kind: 'ok', value: undefined });
    expect(requests).toEqual([{ method: 'PATCH', url: shopUrl(0) }]);
  });

  /** A run whose contract grants a write to a mail API (as only a stored run can carry it:
   *  planning now marks such a target invalid). Moved to `phase`. */
  function runWithMailContract(phase: 'previewed' | 'approved'): string {
    const targets: ExternalPlanned[] = [{ key: GMAIL_VACATION, after: { enableAutoReply: true } }];
    const out = ledger.recordExternalPlan({
      createdBy: 't', principal: OWNER_PRINCIPAL, host: 'gmail.googleapis.com', targets, contract: mintBulkContract('gmail.googleapis.com', [GMAIL_VACATION], 'PUT'),
    });
    if (!out.ok) throw new Error(out.reason);
    const id = out.status.id;
    engineDb.getDb().prepare('UPDATE bulk_runs SET phase = ? WHERE id = ?').run(phase, id);
    if (phase === 'approved') {
      engineDb.getDb().prepare('UPDATE bulk_runs SET approval_checksum = ? WHERE id = ?').run(ledger.computeChecksum(id), id);
    }
    return id;
  }

  it('refuses to approve a run whose contract writes a mail API', () => {
    const id = runWithMailContract('previewed');
    expect(ledger.approve(id, { checksum: ledger.computeChecksum(id)! })).toEqual({ ok: false, reason: 'mail_api' });
  });

  it('refuses to resume an approved run whose contract writes a mail API', () => {
    const id = runWithMailContract('approved');
    expect(ledger.resume(id, { checksum: ledger.computeChecksum(id)! })).toEqual({ ok: false, reason: 'mail_api' });
  });

  it('refuses to plan an undo of a run whose contract writes a mail API', () => {
    const id = runWithMailContract('approved');
    engineDb.getDb().prepare("UPDATE bulk_runs SET phase = 'done' WHERE id = ?").run(id);
    expect(ledger.planUndo(id)).toEqual({ ok: false, reason: 'mail_api' });
  });

  it('reads the contract, not the target list, so the check needs no decryption', () => {
    expect(contractWritesMail('http:gmail.googleapis.com', JSON.stringify({ pathPatterns: ['/gmail/v1/users/me/settings/vacation'] }))).toBe(true);
    expect(contractWritesMail('http:graph.microsoft.com', JSON.stringify({ pathPatterns: ['/v1.0/me/drive/items/1', '/v1.0/me/mailboxSettings'] }))).toBe(true);
    expect(contractWritesMail('http:graph.microsoft.com', JSON.stringify({ pathPatterns: ['/v1.0/me/drive/items/1'] }))).toBe(false);
    expect(contractWritesMail(`http:${SHOP}`, JSON.stringify({ pathPatterns: ['/products/0'] }))).toBe(false);
    expect(contractWritesMail('workspace', null)).toBe(false);
  });
});
