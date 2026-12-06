import { describe, it, expect, vi, afterEach } from 'vitest';
import { SecretStore, maskEngineEnvSecrets, storedValueForms } from './secret-store.js';
import { extractHtmlText } from './html-extract.js';
import type { SecretVault } from './secret-vault.js';

/**
 * The mask on what goes to the model (`maskSecrets`, and `maskEngineEnvSecrets` without a store)
 * finds a stored value also in the forms the engine itself writes it in: as the URL parser writes
 * it into a path or a query, as a host name, JSON-escaped, base64, and a credential inside a JSON
 * value on its own. A short derived form is masked only as a whole token. Placeholders only.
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

describe('a short derived form is masked only as a whole token', () => {
  it('a lower-case form shorter than eight characters stands alone or stays', () => {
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

  it('a field that only describes a credential is not one: its type, its endpoint, its id', () => {
    const store = storeWith(JSON.stringify({ token_type: 'Bearer', token_uri: 'https://oauth2.example.com/token', key_id: 'placeholder-key-id-0', private_key: 'zzzz-zzzz-zzzz-zzzz-zzzz' }));
    const text = 'POST https://oauth2.example.com/token with Authorization: Bearer x, key placeholder-key-id-0';
    expect(store.maskSecrets(text)).toBe(text);
    expect(store.maskSecrets('signed with zzzz-zzzz-zzzz-zzzz-zzzz')).not.toContain('zzzz-zzzz-zzzz');
  });

  it('a credential nested deeper inside a stored JSON value is taken too', () => {
    const store = storeWith(JSON.stringify({ account: { auth: { refresh_token: 'placeholder-refresh-0000' } } }));
    expect(store.maskSecrets('refresh with placeholder-refresh-0000')).not.toContain('placeholder-refresh');
  });

  it('a value that cannot be a host name has no lower-case form', () => {
    expect(storedValueForms(['Pl ace-Holder'])).not.toContain('pl ace-holder');
  });
});

describe('the derived forms follow the values', () => {
  it('two stores with different values mask each their own, one after the other', () => {
    const one = storeWith('First Placeholder 0000');
    const two = storeWith('Second Placeholder 1111');
    const encodedOne = encodeURIComponent('First Placeholder 0000');
    const encodedTwo = encodeURIComponent('Second Placeholder 1111');
    expect(one.maskSecrets(encodedOne)).not.toContain('First');
    expect(two.maskSecrets(encodedTwo)).not.toContain('Second');
    expect(one.maskSecrets(encodedTwo)).toContain('Second');
  });

  it('a derived form of eight characters is masked inside a word, one of seven only alone', () => {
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
