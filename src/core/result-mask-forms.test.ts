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

describe('storedValueForms', () => {
  it('holds the value, its parser path form and its lower case', () => {
    const forms = storedValueForms(['A b']);
    expect(forms).toContain('A b');
    expect(forms).toContain('A%20b');
    expect(forms).toContain('a b');
  });

  it('CONTROL: a text without any stored value is unchanged', () => {
    const store = storeWith('place holder"Value-0000-wxyz');
    const text = 'GET /v1/items?page=2 — ok, 200';
    expect(store.maskSecrets(text)).toBe(text);
  });
});
