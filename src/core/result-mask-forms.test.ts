import { describe, it, expect, vi, afterEach } from 'vitest';
import { SecretStore, maskEngineEnvSecrets, storedValueForms } from './secret-store.js';
import { extractHtmlText } from './html-extract.js';
import { pathHoldsSecret } from './outbound-write.js';
import type { SecretVault } from './secret-vault.js';

/**
 * The mask on what goes to the model (`maskSecrets`, and `maskEngineEnvSecrets` without a store)
 * finds a stored value also in the forms the engine itself writes it in: as the URL parser writes
 * it into a path or a query, as a host name, JSON-escaped, base64, and a credential inside a JSON
 * value on its own. A short derived form is matched as a whole token. Placeholders only.
 */

/** A store whose vault holds one value under a placeholder name. */
function storeWith(value: string): SecretStore {
  const vault = { getAll: () => new Map([['PLACEHOLDER_KEY', { value, scope: 'any', ttlMs: 0 }]]) } as unknown as SecretVault;
  return new SecretStore(undefined, vault);
}

afterEach(() => { vi.unstubAllEnvs(); });

describe('the mask on a text to the model finds a stored value in the forms the engine writes', () => {
  const VALUE = 'place holder"Value-0000-wxyz';

  it('in a URL path and a URL query, as the parser writes them', () => {
    const store = storeWith(VALUE);
    const path = new URL(`https://api.example.com/v1/${VALUE}/x`).pathname;
    const query = new URL(`https://api.example.com/v1?k=${VALUE}`).search;
    for (const text of [`GET ${path}`, `GET /v1${query}`]) {
      const masked = store.maskSecrets(text);
      expect(masked).not.toContain('holder');
      expect(masked).toContain('***');
    }
  });

  it('as a host name, in lower case and in its ASCII form', () => {
    // A value of 16 characters or more keeps its last four in the mask, as everywhere.
    const store = storeWith('Tenant-Placeholder-7Q');
    expect(store.maskSecrets('redirect to tenant-placeholder-7q.example.com')).toBe('redirect to ***r-7q.example.com');
    const unicode = storeWith('bücher-platzhalter-77');
    const ascii = new URL('https://bücher-platzhalter-77.example.com/').hostname.split('.')[0]!;
    const masked = unicode.maskSecrets(`host ${ascii}.example.com`);
    expect(masked).not.toContain(ascii.slice(0, 12));
    expect(masked).toMatch(/^host \*\*\*\S{0,4}\.example\.com$/);
  });

  it('base64 of a short value', () => {
    const b64 = Buffer.from('pw-short', 'utf8').toString('base64');
    expect(storeWith('pw-short').maskSecrets(`auth ${b64}`)).toBe('auth ***');
  });

  it('JSON-escaped and base64', () => {
    const store = storeWith(VALUE);
    const escaped = JSON.stringify(VALUE).slice(1, -1);
    const b64 = Buffer.from(VALUE, 'utf8').toString('base64');
    expect(store.maskSecrets(`body: "${escaped}"`)).not.toContain('holder');
    expect(store.maskSecrets(`auth ${b64}`)).not.toContain(b64.slice(0, 12));
  });

  it('a credential inside a stored JSON value, on its own, and not the account address beside it', () => {
    const store = storeWith(JSON.stringify({ user: 'someone@example.com', pass: 'app-password-placeholder-00' }));
    const masked = store.maskSecrets('login for someone@example.com failed with app-password-placeholder-00');
    expect(masked).not.toContain('app-password');
    expect(masked).toContain('someone@example.com');
  });

  it('in the links an HTML extract lists against a base that holds the value', () => {
    const store = storeWith(VALUE);
    const pad = `<p>${'Fliesstext. '.repeat(40)}</p>`;
    const base = `https://example.com/docs/${VALUE}/`;
    const { text } = extractHtmlText(`<body>${pad}<a href="next">Next</a><a href="?page=2">Page 2</a></body>`, { maxChars: 50_000, baseUrl: base });
    expect(text).toContain('Next');
    const masked = store.maskSecrets(text);
    expect(masked).not.toContain('holder');
    expect(masked).toContain('— Next');
  });

  it('without a store, the engine\'s own env secrets in those forms too', () => {
    vi.stubEnv('GOOGLE_CLIENT_SECRET', VALUE);
    const path = new URL(`https://api.example.com/v1/${VALUE}`).pathname;
    expect(maskEngineEnvSecrets(`GET ${path}`)).not.toContain('holder');
  });
});

describe('a short derived form is matched as a whole token', () => {
  it('a short lower-case form is matched as a whole token, a word containing it is ordinary text', () => {
    const store = storeWith('Ab3X');
    expect(store.maskSecrets('code ab3x here')).toBe('code *** here');
    expect(store.maskSecrets('crab3xy')).toBe('crab3xy');
  });

  it('CONTROL: the stored value itself is masked wherever it occurs, as before', () => {
    const store = storeWith('Ab3X');
    expect(store.maskSecrets('crAb3Xy')).toBe('cr***y');
  });
});

describe('the forms as the URL parser writes them', () => {
  // `@`, `/`, `:` and `'` stay as written in a path; `encodeURIComponent` would escape them.
  const VALUE = "pl@ce/x:y'z^w`Q";

  it('in a path: the parser\'s own form, which no other encoder writes', () => {
    const path = new URL(`https://api.example.com/v1/${VALUE}`).pathname.slice('/v1/'.length);
    expect(path).not.toBe(encodeURIComponent(VALUE));
    expect(storedValueForms([VALUE])).toContain(path);
    // Masked whole; a form of 16 characters or more keeps its last four in the mask, as everywhere.
    expect(storeWith(VALUE).maskSecrets(`GET /v1/${path}`)).toBe(`GET /v1/***${path.slice(-4)}`);
  });

  it('in a query: the parser\'s own form, which differs from the path form', () => {
    const query = new URL(`https://api.example.com/v1?k=${VALUE}`).search.slice('?k='.length);
    const path = new URL(`https://api.example.com/v1/${VALUE}`).pathname.slice('/v1/'.length);
    expect(query).not.toBe(path);
    expect(storedValueForms([VALUE])).toContain(query);
    expect(storeWith(VALUE).maskSecrets(`GET /v1?k=${query}`)).toBe(`GET /v1?k=***${query.slice(-4)}`);
  });

  it('without the tabs and line breaks the parser drops, and with a backslash read as a slash in a path', () => {
    const value = 'tab\tbreak\nback\\slash-0000';
    const path = new URL(`https://api.example.com/${value}`).pathname.slice(1);
    expect(storedValueForms([value])).toContain(path);
  });
});

describe('the mask does not take for a stored value what only resembles one', () => {
  it('a number is not masked as the IPv4 address the host parser would read it as', () => {
    const store = storeWith('12345678');
    expect(store.maskSecrets('server 0.188.97.78 and 10.0.1.0 answered')).toBe('server 0.188.97.78 and 10.0.1.0 answered');
  });

  it('a Bearer header and a token endpoint are not taken under a mandate for holding a stored value', () => {
    const store = storeWith(JSON.stringify({ token_type: 'Bearer', token_uri: 'https://oauth2.example.com/token', private_key: 'zzzz-zzzz-zzzz-zzzz-zzzz' }));
    const mask = (t: string): string => store.maskSecrets(t);
    // What the mandate checks: a header value the mask changes, a path the mask changes.
    expect(mask('Bearer x')).toBe('Bearer x');
    expect(pathHoldsSecret('https://oauth2.example.com/token', mask)).toBe(false);
    expect(mask('signed with zzzz-zzzz-zzzz-zzzz-zzzz')).not.toContain('zzzz-zzzz-zzzz');
  });

  it('a value that cannot be a host name has no lower-case form', () => {
    expect(storedValueForms(['Pl ace-Holder'])).not.toContain('pl ace-holder');
  });
});

describe('a stored JSON value is secret as a whole, but for the fields that only describe it', () => {
  const hidden = (store: SecretStore, v: string): boolean => !store.maskSecrets(`x ${v} y`).includes(v);

  it('a mail account: the address and the date stay, the password is masked', () => {
    const store = storeWith(JSON.stringify({ user: 'someone@example.com', pass: 'app-pw-placeholder', storedAt: '2026-01-02T03:04:05.000Z' }));
    expect(hidden(store, 'someone@example.com')).toBe(false);
    expect(hidden(store, '2026-01-02T03:04:05.000Z')).toBe(false);
    expect(hidden(store, 'app-pw-placeholder')).toBe(true);
  });

  it('a Google sign-in: the account, the scopes, the expiry and the grant stay, the tokens are masked', () => {
    const store = storeWith(JSON.stringify({ access_token: 'ya-access-placeholder', refresh_token: 'ya-refresh-placeholder', expires_at: 1767225600000, grant_id: 'grant-placeholder-0000', scopes: ['https://www.googleapis.com/auth/gmail.readonly'], email: 'someone@example.com' }));
    expect(hidden(store, 'https://www.googleapis.com/auth/gmail.readonly')).toBe(false);
    expect(hidden(store, 'someone@example.com')).toBe(false);
    expect(hidden(store, '1767225600000')).toBe(false);
    expect(hidden(store, 'grant-placeholder-0000')).toBe(false);
    expect(hidden(store, 'ya-access-placeholder')).toBe(true);
    expect(hidden(store, 'ya-refresh-placeholder')).toBe(true);
  });

  it('a Microsoft sign-in: the tenant, the scopes and the account stay, the tokens are masked', () => {
    const store = storeWith(JSON.stringify({ access_token: 'ms-access-placeholder', refresh_handle: 'ms-handle-placeholder', expires_at: 1, scopes: ['Mail.Read', 'offline_access'], tid: '00000000-0000-0000-0000-000000000000', email: 'someone@example.com' }));
    expect(store.maskSecrets('may Mail.Read and offline_access')).toBe('may Mail.Read and offline_access');
    expect(hidden(store, '00000000-0000-0000-0000-000000000000')).toBe(false);
    expect(hidden(store, 'someone@example.com')).toBe(false);
    expect(hidden(store, 'ms-access-placeholder')).toBe(true);
    expect(hidden(store, 'ms-handle-placeholder')).toBe(true);
  });

  it('a service-account key: every descriptive field stays, the private key is masked', () => {
    const descriptive = {
      type: 'service_account', project_id: 'placeholder-project', private_key_id: 'placeholder-key-id-0000',
      client_email: 'robot@placeholder-project.iam.example.com', client_id: '000000000000000000000',
      auth_uri: 'https://accounts.example.com/o/oauth2/auth', token_uri: 'https://oauth2.example.com/token',
      auth_provider_x509_cert_url: 'https://www.example.com/oauth2/v1/certs',
      client_x509_cert_url: 'https://www.example.com/robot/v1/metadata/x509/robot', universe_domain: 'example.com',
    };
    const store = storeWith(JSON.stringify({ ...descriptive, private_key: 'pk-placeholder-zzzz' }));
    for (const v of Object.values(descriptive)) expect(hidden(store, v), v).toBe(false);
    expect(hidden(store, 'pk-placeholder-zzzz')).toBe(true);
  });

  it('the other descriptive names stay too: account_id, key_id, token_type, scope, expires_in', () => {
    const store = storeWith(JSON.stringify({ account_id: 'acct-placeholder', key_id: 'kid-placeholder', token_type: 'urn-type-placeholder', scope: 'scope-placeholder', expires_in: 'exp-placeholder', secret: 'hidden-placeholder' }));
    for (const v of ['acct-placeholder', 'kid-placeholder', 'urn-type-placeholder', 'scope-placeholder', 'exp-placeholder']) expect(hidden(store, v), v).toBe(false);
    expect(hidden(store, 'hidden-placeholder')).toBe(true);
  });

  it('a name is compared in lower case', () => {
    const store = storeWith(JSON.stringify({ Client_Email: 'robot@example.com', Secret: 'hidden-placeholder' }));
    expect(hidden(store, 'robot@example.com')).toBe(false);
    expect(hidden(store, 'hidden-placeholder')).toBe(true);
  });

  it('an unknown name is masked, and so is a secret_id, a nested token and a short pass', () => {
    const store = storeWith(JSON.stringify({ whatever: 'unknown-placeholder', secret_id: 'sid-placeholder', outer: { inner: { token: 'nested-placeholder' } }, pass: 'pw12' }));
    expect(hidden(store, 'unknown-placeholder')).toBe(true);
    expect(hidden(store, 'sid-placeholder')).toBe(true);
    expect(hidden(store, 'nested-placeholder')).toBe(true);
    expect(store.maskSecrets('pin pw12 here')).toBe('pin *** here');
    expect(store.maskSecrets('pw123')).toBe('pw123');
  });

  it('an object under a descriptive name is read like any other', () => {
    const store = storeWith(JSON.stringify({ user: { login: 'login-placeholder', password: 'pw-nested-placeholder' }, pass: 'outer-pw-placeholder' }));
    expect(hidden(store, 'pw-nested-placeholder')).toBe(true);
    expect(hidden(store, 'login-placeholder')).toBe(true);
  });

  it('a user name beside a password stays, a user name alone or beside an empty password is masked', () => {
    const mail = storeWith(JSON.stringify({ user: 'someone@example.com', pass: 'app-pw-placeholder' }));
    const keyAsUser = storeWith(JSON.stringify({ user: 'key-as-user-placeholder', pass: '' }));
    const alone = storeWith(JSON.stringify({ User: 'user-alone-placeholder' }));
    const withPassword = storeWith(JSON.stringify({ user: 'someone@example.com', Password: 'pw-placeholder' }));
    expect(hidden(mail, 'someone@example.com')).toBe(false);
    expect(hidden(withPassword, 'someone@example.com')).toBe(false);
    expect(hidden(keyAsUser, 'key-as-user-placeholder')).toBe(true);
    expect(hidden(alone, 'user-alone-placeholder')).toBe(true);
  });

  it('an integer of six digits or more is masked; a port, a count and a listed field are ordinary text', () => {
    const store = storeWith(JSON.stringify({ pin: 482913, port: 993, count: 99999, expires_at: 1767225600000, ratio: 1234567.5 }));
    expect(store.maskSecrets('pin 482913 here')).toBe('pin *** here');
    expect(store.maskSecrets('x4829130')).toBe('x4829130');
    expect(store.maskSecrets('imap port 993, 99999 left, until 1767225600000, ratio 1234567.5'))
      .toBe('imap port 993, 99999 left, until 1767225600000, ratio 1234567.5');
  });

  it('a long integer is masked in the digits it is stored in, also where parsing would change them', () => {
    // Written as stored text: JSON.stringify of a parsed number would already have lost the digits.
    const store = storeWith('{"account": 12345678901234567890123, "near": 9007199254740993, "written": 4.5e21}');
    expect(hidden(store, '12345678901234567890123')).toBe(true);
    expect(hidden(store, '9007199254740993')).toBe(true);
    expect(hidden(store, '4.5e21')).toBe(true);
  });

  it('a long integer is masked also as parsing writes it', () => {
    const store = storeWith('{"account": 12345678901234567890123, "written": 4.5e21}');
    expect(hidden(store, '1.2345678901234568e+22')).toBe(true);
    expect(hidden(store, '4.5e+21')).toBe(true);
  });

  it('CONTROL: a number stored as the whole value, and a long integer under a listed field, stay as before', () => {
    const whole = storeWith('12345678901234567890123');
    expect(hidden(whole, '12345678901234567890123')).toBe(true);
    expect(hidden(whole, '1.2345678901234568e+22')).toBe(false);
    const listed = storeWith('{"expires_at": 12345678901234567890123, "pin": 482913}');
    expect(hidden(listed, '12345678901234567890123')).toBe(false);
    expect(hidden(listed, '482913')).toBe(true);
  });

  it('a value nested deeper than a reviver can parse still yields its parts', () => {
    const nested = (depth: number): string => `{"a":${'['.repeat(depth)}{"pin":4829130}${']'.repeat(depth)}}`;
    const reviverParses = (depth: number): boolean => {
      try { JSON.parse(nested(depth), (_k: string, v: unknown) => v); return true; } catch { return false; }
    };
    let depth = 100;
    while (reviverParses(depth)) depth *= 2;
    // The first depth past the reviver's limit that a plain parse still takes.
    let low = depth / 2;
    while (depth - low > 1) { const mid = Math.floor((low + depth) / 2); if (reviverParses(mid)) low = mid; else depth = mid; }
    expect(reviverParses(depth)).toBe(false);
    expect(storedValueForms([nested(depth)])).toContain('4829130');
  });

  it('a descriptive name under any parent stays', () => {
    const store = storeWith(JSON.stringify({ credentials: { token_uri: 'https://oauth2.example.com/token', token: 'tok-placeholder' } }));
    expect(hidden(store, 'https://oauth2.example.com/token')).toBe(false);
    expect(hidden(store, 'tok-placeholder')).toBe(true);
  });
});

describe('the parser forms that depend on the runtime', () => {
  it('a path form with and without the caret escaped', () => {
    // `{` is escaped in a path only and `@` stays there, so the two path forms, the query form
    // and the URL-component form are four different strings.
    const value = 'a^b{c@d e-placeholder';
    const forms = storedValueForms([value]);
    const path = 'a%5Eb%7Bc@d%20e-placeholder';
    const pathKeepingCaret = 'a^b%7Bc@d%20e-placeholder';
    const query = 'a^b{c@d%20e-placeholder';
    expect(new Set([path, pathKeepingCaret, query, encodeURIComponent(value)]).size).toBe(4);
    expect(forms).toContain(path);
    expect(forms).toContain(pathKeepingCaret);
    expect(forms).toContain(query);
  });

  it('a host name with letters outside ASCII in lower case, as a domain the engine lower-cases is written', () => {
    const store = storeWith('Bücher-Platzhalter-77');
    expect(store.maskSecrets('domain bücher-platzhalter-77.example')).not.toContain('platzhalter');
  });

  it('a host with a port in lower case', () => {
    expect(storedValueForms(['Api.Example.com:8443'])).toContain('api.example.com:8443');
  });
});

describe('the derived forms follow the values', () => {
  it('two stores with different values mask each their own, one after the other', () => {
    const one = storeWith('First Placeholder 0000');
    const two = storeWith('Second Placeholder 2222');
    const encodedOne = encodeURIComponent('First Placeholder 0000');
    const encodedTwo = encodeURIComponent('Second Placeholder 2222');
    expect(one.maskSecrets(encodedOne)).not.toContain('First');
    expect(two.maskSecrets(encodedTwo)).not.toContain('Second');
    expect(one.maskSecrets(encodedTwo)).toContain('Second');
  });

  it('a derived form at the threshold is masked inside a word, one below it as a whole token', () => {
    // The parser path form of a value with one space is two characters longer than the value.
    const seven = storeWith('A b3X');     // path form `A%20b3X`: 7 characters
    const eight = storeWith('A b3XY');    // path form `A%20b3XY`: 8 characters
    expect(seven.maskSecrets('xA%20b3Xy')).toBe('xA%20b3Xy');
    expect(seven.maskSecrets('x A%20b3X y')).toBe('x *** y');
    expect(eight.maskSecrets('xA%20b3XYy')).toBe('x***y');
  });
});

describe('storedValueForms', () => {
  it('holds the value, its parser path form, and a host-capable value\'s lower case', () => {
    const forms = storedValueForms(['A b', 'Host-Placeholder']);
    expect(forms).toContain('A b');
    expect(forms).toContain('A%20b');
    expect(forms).toContain('host-placeholder');
  });

  it('CONTROL: a text without any stored value is unchanged', () => {
    const store = storeWith('place holder"Value-0000-wxyz');
    const text = 'GET /v1/items?page=2 — ok, 200';
    expect(store.maskSecrets(text)).toBe(text);
  });
});
