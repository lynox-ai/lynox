import { describe, it, expect } from 'vitest';
import { ADDRESS_PART_MAX_CHARS, addressCarriesData, bodyCarriesData, headersCarryData, shownAddress, shownBody, shownHeaders } from './url-data.js';
import { maskSecretPatterns } from './secret-store.js';

// A 71-character run, as base64 of real data looks.
const RUN = 'QmFzZTY0IGVuY29kZWQgZGF0YSB0aGF0IGlzIGxvbmcgZW5vdWdoIHRvIGJlIGZsYWdnZWQ';

describe('addressCarriesData', () => {
  it('flags a path longer than the bound, and not one at it', () => {
    const at = `/${'a'.repeat(ADDRESS_PART_MAX_CHARS - 1)}`;
    expect(addressCarriesData(`https://api.example.ch${at}`, { query: false })).toBeNull();
    expect(addressCarriesData(`https://api.example.ch${at}b`, { query: false })).toBe('long');
  });

  it('flags a base64 run in the path, as sent and decoded once', () => {
    expect(addressCarriesData(`https://api.example.ch/v1/${RUN}`, { query: false })).toBe('encoded');
    // The decoded form is read as well.
    const half = RUN.slice(0, 35);
    expect(addressCarriesData(`https://api.example.ch/v1/${half}%2B${half}`, { query: false })).toBe('encoded');
  });

  it('CONTROL: a long path of plain words is not flagged', () => {
    const words = '/repos/owner/project/contents/src/components/settings/panels/advanced';
    expect(words.length).toBeGreaterThan(64);
    expect(addressCarriesData(`https://api.example.ch${words}`, { query: false })).toBeNull();
  });

  it('CONTROL: an ordinary API path of a code host is not flagged', () => {
    const path = '/repos/Microsoft/TypeScript/commits/4f5e6d7c8b9a0f1e2d3c4b5a69788796a5b4c3d2';
    expect(path.length).toBeGreaterThan(64);
    expect(addressCarriesData(`https://api.example.ch${path}`, { query: false })).toBeNull();
  });

  it('reads the query only when asked to, with the GET check\'s shapes', () => {
    const lower = 'a'.repeat(70);
    expect(addressCarriesData(`https://api.example.ch/v1?d=${lower}`, { query: false })).toBeNull();
    // As sent, any long base64 run in a query counts, as the GET check flags it.
    expect(addressCarriesData(`https://api.example.ch/v1?d=${lower}`, { query: true })).toBe('encoded');
    expect(addressCarriesData(`https://api.example.ch/v1?d=${'x'.repeat(ADDRESS_PART_MAX_CHARS)}`, { query: true })).toBe('long');
    expect(addressCarriesData('https://api.example.ch/v1?page=2&sort=name', { query: true })).toBeNull();
  });

  it('an address that does not parse carries nothing here', () => {
    expect(addressCarriesData('not a url', { query: true })).toBeNull();
  });
});

describe('shownAddress', () => {
  const mask = (text: string): string => text.replace(/sk-test-[A-Za-z0-9]+/g, '***');

  it('shows host, path and query, with a long value cut to its start and its length', () => {
    expect(shownAddress(`https://api.example.ch/v1/${RUN}?page=2`, mask, 'en')).toBe(`api.example.ch/v1/${RUN.slice(0, 12)}…(${String(RUN.length)} characters)?page=2`);
    expect(shownAddress(`https://api.example.ch/v1/${RUN}?page=2`, mask, 'de')).toBe(`api.example.ch/v1/${RUN.slice(0, 12)}…(${String(RUN.length)} Zeichen)?page=2`);
  });

  it('masks what the mask finds before it cuts', () => {
    expect(shownAddress('https://api.example.ch/v1?key=sk-test-abc123', mask, 'en')).toBe('api.example.ch/v1?key=***');
  });

  it('caps path and query at a fixed length and says how long they were', () => {
    const many = Array.from({ length: 60 }, (_v, i) => `p${String(i)}=v`).join('&');
    const shown = shownAddress(`https://api.example.ch/x?${many}`, mask, 'en')!;
    expect(shown.startsWith('api.example.ch/x?p0=v&')).toBe(true);
    expect(shown.endsWith(`…(${String(`/x?${many}`.length)} characters)`)).toBe(true);
    expect(shown.length).toBeLessThan(300);
  });

  it('counts the length as sent, not the shortened text, when a long value was cut first', () => {
    const many = Array.from({ length: 60 }, (_v, i) => `p${String(i)}=v`).join('&');
    const sent = `/x/${RUN}?${many}`;
    const shown = shownAddress(`https://api.example.ch${sent}`, mask, 'en')!;
    expect(shown.startsWith(`api.example.ch/x/${RUN.slice(0, 12)}…(${String(RUN.length)} characters)?p0=v&`)).toBe(true);
    expect(shown.endsWith(`…(${String(sent.length)} characters)`)).toBe(true);
  });

  it('at the cap a shortened value is shown whole or not at all, never with its mark cut', () => {
    const sent = `/${'a/'.repeat(110)}${RUN}?x=1`;
    expect(shownAddress(`https://api.example.ch${sent}`, mask, 'en')).toBe(`api.example.ch/${'a/'.repeat(110)}…(${String(sent.length)} characters)`);
  });

  it('an address that does not parse shows nothing', () => {
    expect(shownAddress('not a url', mask, 'en')).toBeNull();
  });
});

describe('bodyCarriesData', () => {
  const search = (value: string): string => JSON.stringify([{ field: 'name_1', value, criteria: 'like' }]);

  it('flags a body past the bound as a whole, and not one at it', () => {
    const at = JSON.stringify({ q: 'a'.repeat(ADDRESS_PART_MAX_CHARS - 8) });
    expect(at.length).toBe(ADDRESS_PART_MAX_CHARS);
    expect(bodyCarriesData(at)).toBeNull();
    expect(bodyCarriesData(JSON.stringify({ q: 'a'.repeat(ADDRESS_PART_MAX_CHARS - 7) }))).toBe('long');
  });

  it('flags an encoded run in a value as sent', () => {
    expect(bodyCarriesData(search(RUN))).toBe('encoded');
  });

  it('flags an encoded run that escapes split in the body as sent, in the value JSON reads', () => {
    const escaped = [...RUN].map((c, i) => (i % 10 === 5 ? `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}` : c)).join('');
    const body = `{"q":"${escaped}"}`;
    expect(/[A-Za-z0-9+/=]{64,}/.test(body)).toBe(false);
    expect(bodyCarriesData(body)).toBe('encoded');
  });

  it('flags a run as sent that the escape before it lengthens, though JSON reads it shorter', () => {
    // As sent, the "n" of the escape starts the run: 65 characters, with a lower-case letter.
    // As JSON reads it, a line break stands before 64 characters with no lower-case letter.
    const body = `{"q":"\\n${'A1'.repeat(32)}"}`;
    expect(JSON.parse(body)).toEqual({ q: `\n${'A1'.repeat(32)}` });
    expect(/[a-z]/.test((JSON.parse(body) as { q: string }).q)).toBe(false);
    expect(bodyCarriesData(body)).toBe('encoded');
  });

  it('reads keys and nested values as JSON reads them', () => {
    const key = `{"${[...RUN].map((c, i) => (i % 10 === 5 ? `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}` : c)).join('')}":1}`;
    expect(bodyCarriesData(key)).toBe('encoded');
    const deep = `{"a":[{"b":["${[...RUN].map((c, i) => (i % 10 === 5 ? `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}` : c)).join('')}"]}]}`;
    expect(bodyCarriesData(deep)).toBe('encoded');
  });

  it('counts a body that does not read as JSON as carrying data', () => {
    expect(bodyCarriesData('name_1=Muster')).toBe('encoded');
    expect(bodyCarriesData('')).toBe('encoded');
  });

  it('CONTROL: a search for names, numbers and dates carries nothing', () => {
    expect(bodyCarriesData(search('Muster AG'))).toBeNull();
    expect(bodyCarriesData(JSON.stringify([{ field: 'updated_at', value: '2026-12-01 00:00:00', criteria: '>' }, { field: 'id', value: 4711, criteria: '=' }]))).toBeNull();
  });
});

describe('shownBody', () => {
  const mask = (text: string): string => maskSecretPatterns(text);

  it('cuts a long value to its start and its length, and masks a credential', () => {
    const token = `ghp_${'A1b2C3d4E5'.repeat(2)}`;
    const shown = shownBody(JSON.stringify({ q: RUN, t: token }), mask, 'en');
    expect(shown.startsWith(`{"q":"${RUN.slice(0, 12)}…(${String(RUN.length)} characters)","t":"***`)).toBe(true);
    expect(shown).not.toContain(token);
    expect(shownBody(JSON.stringify({ q: RUN }), mask, 'de')).toBe(`{"q":"${RUN.slice(0, 12)}…(${String(RUN.length)} Zeichen)"}`);
  });

  it('shows at most the cap and then the length as sent', () => {
    const body = JSON.stringify(Array.from({ length: 30 }, (_, i) => ({ v: `Muster ${String(i)}` })));
    const shown = shownBody(body, mask, 'en');
    expect(shown.endsWith(`…(${String(body.length)} characters)`)).toBe(true);
    expect(shown.length).toBeLessThan(body.length);
  });
});

describe('headersCarryData', () => {
  it('flags headers past the bound, and not ones at it', () => {
    const half = 'a'.repeat(ADDRESS_PART_MAX_CHARS / 2 - 2);
    expect(headersCarryData({ XA: half, XB: half })).toBeNull();
    expect(headersCarryData({ XA: half, XB: `${half}b` })).toBe('long');
  });

  it('reads the names as well as the values', () => {
    expect(headersCarryData({ [`X-${'n'.repeat(ADDRESS_PART_MAX_CHARS)}`]: 'v' })).toBe('long');
    expect(headersCarryData({ [`X-${RUN}`]: 'v' })).toBe('encoded');
  });

  it('flags an encoded run in a value', () => {
    expect(headersCarryData({ 'X-Note': RUN })).toBe('encoded');
    expect(headersCarryData({ Authorization: `Bearer ${RUN}` })).toBe('encoded');
  });

  it('CONTROL: version, content, cache and stored-secret headers carry nothing', () => {
    expect(headersCarryData({ 'X-GitHub-Api-Version': '2022-11-28', Accept: 'application/vnd.github+json', 'If-None-Match': `"${'0123456789abcdef'.repeat(2)}01234567"` })).toBeNull();
    expect(headersCarryData({ 'X-Shopify-API-Version': '2024-10', Authorization: 'Bearer secret:SHOP_TOKEN' })).toBeNull();
    expect(headersCarryData({})).toBeNull();
  });

  it('reads a value that is not text as text', () => {
    expect(headersCarryData({ 'X-Note': [RUN] as unknown as string })).toBe('encoded');
  });
});

describe('shownHeaders', () => {
  const mask = (text: string): string => text.replace(/sk-test-[A-Za-z0-9]+/g, '***');

  it('shows each header as name and value, a credential masked and a long value cut', () => {
    expect(shownHeaders({ Accept: 'application/json', 'X-Key': 'sk-test-abc123', 'X-Note': RUN }, mask, 'en')).toEqual({
      entries: ['Accept: application/json', 'X-Key: ***…(14 characters)', `X-Note: ${RUN.slice(0, 12)}…(${String(RUN.length)} characters)`],
      cap: null,
    });
    expect(shownHeaders({ 'X-Note': RUN }, mask, 'de')).toEqual({ entries: [`X-Note: ${RUN.slice(0, 12)}…(${String(RUN.length)} Zeichen)`], cap: null });
  });

  it('keeps a header whose value holds a semicolon as one entry', () => {
    expect(shownHeaders({ 'Content-Type': 'text/plain; charset=utf-8', Accept: 'application/json' }, mask, 'en')).toEqual({
      entries: ['Content-Type: text/plain; charset=utf-8', 'Accept: application/json'],
      cap: null,
    });
  });

  it('a value the credential mask hides still shows how long it is, with the real mask', () => {
    const value = `Bearer ${RUN}`;
    const shown = shownHeaders({ Authorization: value }, (text) => maskSecretPatterns(text), 'de')!.entries[0]!;
    expect(shown).not.toContain(RUN);
    expect(shown.startsWith('Authorization: ')).toBe(true);
    expect(shown.endsWith(`…(${String(value.length)} Zeichen)`)).toBe(true);
  });

  it('shows the same entries the check reads, a value that is not text included', () => {
    expect(shownHeaders({ 'X-Count': 3 as unknown as string }, mask, 'en')).toEqual({ entries: ['X-Count: 3'], cap: null });
  });

  it('cuts a long name as it cuts a long value', () => {
    expect(shownHeaders({ [`X-${RUN}`]: 'v' }, mask, 'en')!.entries).toEqual([`${`X-${RUN}`.slice(0, 12)}…(${String(RUN.length + 2)} characters): v`]);
  });

  it('caps what it shows with whole entries and gives the length as sent', () => {
    const headers = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`X-${String(i)}`, 'value']));
    const sent = Object.entries(headers).reduce((sum, [n, v]) => sum + `${n}: ${v}`.length, 0);
    const shown = shownHeaders(headers, mask, 'en')!;
    expect(shown.cap).toEqual({ kind: 'omitted', sent });
    expect(shown.entries.length).toBeGreaterThan(0);
    expect(shown.entries.length).toBeLessThan(40);
    expect(shown.entries).toEqual(shown.entries.map((_, i) => `X-${String(i)}: value`));
    expect(shown.entries.join('').length).toBeLessThanOrEqual(240);
  });

  it('at the cap a header is shown whole or not at all, never cut inside its value', () => {
    const lead = 'a '.repeat(110);
    const sent = `X-A: ${lead}`.length + `X-B: ${RUN}`.length;
    expect(`X-A: ${lead}`.length).toBeLessThan(240);
    expect(shownHeaders({ 'X-A': lead, 'X-B': RUN }, mask, 'en')).toEqual({ entries: [`X-A: ${lead}`], cap: { kind: 'omitted', sent } });
  });

  it('a first header past the cap alone keeps its plain text up to the cap', () => {
    const value = 'b '.repeat(200);
    expect(shownHeaders({ 'X-A': value }, mask, 'de')).toEqual({ entries: [`X-A: ${value}`.slice(0, 240)], cap: { kind: 'cut', sent: `X-A: ${value}`.length } });
  });

  it('a first header past the cap alone never shows a shortened value cut', () => {
    const lead = 'a '.repeat(115);
    const sent = `X-A: ${lead}${RUN}`.length;
    expect(shownHeaders({ 'X-A': `${lead}${RUN}` }, mask, 'en')).toEqual({ entries: [`X-A: ${lead}`], cap: { kind: 'cut', sent } });
  });

  it('a first header past the cap with more after it is shortened and the rest left out', () => {
    const value = 'b '.repeat(200);
    const sent = `X-A: ${value}`.length + 'X-B: v'.length;
    expect(shownHeaders({ 'X-A': value, 'X-B': 'v' }, mask, 'en')).toEqual({ entries: [`X-A: ${value}`.slice(0, 240)], cap: { kind: 'cutOmitted', sent } });
  });

  it('no headers show nothing', () => {
    expect(shownHeaders({}, mask, 'en')).toBeNull();
  });
});
