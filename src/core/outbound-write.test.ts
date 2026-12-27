import { describe, it, expect, afterEach, vi } from 'vitest';
import { SecretStore } from './secret-store.js';
import {
  GATE_READ_MAX_BYTES, READING_BUDGET_CHARS, URL_MAX_BYTES, SHOWN_HEADER_MAX_CHARS, headersForQuestion, pathReadable, pathHoldsSecret, queryForQuestion, urlQueryStrings, bodyFieldNames, bodyForQuestion, bodyMayWriteGraphql, urlMayWriteGraphql, sentBytes, carriesInlineBinary, effectiveWriteMethod, bodyOverrideUnread, writeMethodShown, writeMethodsShown, overrideUnreadInPath, graphqlUrlWrites, graphqlWrite, isGraphqlEndpoint, writeMethodsNamed, retargetingHeader, isOutboundEffectWrite, isOutboundEffectFieldWrite, OUTBOUND_EFFECT_FIELDS, outboundEffectOfWrite, outboundEffectReasons, EFFECT_REASONS_MAX, UNCLEAR_SAYS, TOOL_CALL_SAYS, STORE_CHECKOUT_SAYS, PLUGIN_DOOR_SAYS, goesThroughPluginDoor, isRequestShapingHeaderName, normalizeWritePath, outboundEffectField, pathForQuestion, readAddressWrites,
} from './outbound-write.js';

const U = 'https://h.example/a';

describe('effectiveWriteMethod', () => {
  it.each([
    ['POST', {}, U, 'POST'],
    ['post', {}, U, 'POST'],
    ['POST', { 'X-HTTP-Method-Override': 'delete' }, U, 'DELETE'],
    ['POST', { 'x-http-method': 'PATCH' }, U, 'PATCH'],
    ['POST', { 'X-Method-Override': 'GET' }, U, 'POST'],
    ['DELETE', { 'X-HTTP-Method-Override': 'POST' }, U, 'DELETE'],
    ['GET', { ' X-HTTP-Method-Override ': ' PUT ' }, U, 'PUT'],
    ['GET', {}, 'https://h.example/a?_method=DELETE', 'DELETE'],
    ['GET', {}, 'https://h.example/a?_METHOD=post', 'POST'],
    ['GET', { 'X-Unrelated': 'DELETE' }, U, 'GET'],
    ['GET', { 'X-HTTP-Method-Override': '' }, U, 'GET'],
  ] as const)('%s with %j at %s is gated as %s', (method, headers, url, want) => {
    expect(effectiveWriteMethod(method, { ...headers }, url)).toBe(want);
  });

  // Each of the three override headers, in any case a client may write it and with `_` for `-`:
  // a server's header lookup ignores case, so the gate must too.
  it.each(['X-HTTP-Method-Override', 'X-HTTP-Method', 'X-Method-Override'].flatMap((name) => [
    name, name.toLowerCase(), name.toUpperCase(), name.replace(/-/g, '_'),
  ]))('a POST with %s: DELETE is gated as DELETE', (name) => {
    expect(effectiveWriteMethod('POST', { [name]: 'DELETE' }, U)).toBe('DELETE');
    expect(writeMethodsNamed('GET', { [name]: 'PATCH' }, U)).toEqual(['PATCH']);
  });
});

// A name counts when some common parser reads it as the override (PHP 8.3 `parse_str` measured,
// Express's `qs` measured, Rack 2 and ASP.NET MVC from their documented parsing), or when it is
// read as one on purpose (`_method[`: cut at the bracket); a name no parser reads as one stays a field.
describe('a query or form name a server may read as the override', () => {
  const FORM = { 'Content-Type': 'application/x-www-form-urlencoded' };
  it.each([
    ['.method', 'DELETE'],
    ['%2Emethod', 'DELETE'],
    ['+_method', 'DELETE'],
    ['%20_method', 'DELETE'],
    ['_method%00x', 'DELETE'],
    ['_method[]', 'DELETE'],
    ['_method%5B%5D', 'DELETE'],
    ['_method[x]y', 'DELETE'],
    ['_method[a][b]', 'DELETE'],
    ['_method[', 'DELETE'],
    ['_method]', 'DELETE'],
    ['[_method]', 'DELETE'],
    [']]_method]]', 'DELETE'],
    ['._method', 'DELETE'],
    ['._method.', 'DELETE'],
    ['._method..', 'DELETE'],
    ['X-HTTP-Method-Override', 'DELETE'],
    ['x-method-override', 'DELETE'],
    ['+method', 'POST'],
    ['[method', 'POST'],
    ['_method.', 'POST'],
    ['_method+', 'POST'],
    ['%00_method', 'POST'],
    ['data[_method]', 'POST'],
    ['x[_method]', 'POST'],
    ['payment_method', 'POST'],
    ['_method.x', 'POST'],
    ['.x._method', 'POST'],
  ] as const)('%s=DELETE is gated as %s, in the query and in a form body', (name, want) => {
    expect(effectiveWriteMethod('POST', {}, `${U}?${name}=DELETE`)).toBe(want);
    expect(effectiveWriteMethod('POST', FORM, U, `${name}=DELETE`)).toBe(want);
  });

  // A server that splits the query on `;` too (Rack before 3, Python's `parse_qs` before 3.9.2,
  // servlet containers on request) or decodes `%uXXXX` (IIS) reads an override `searchParams` does
  // not see as a field of its own.
  it.each([
    ['x=1;_method=DELETE', 'DELETE'],
    ['%u005fmethod=DELETE', 'DELETE'],
    ['x=1;y=2', 'GET'],
  ] as const)('reads ?%s on a GET as %s', (query, want) => {
    expect(effectiveWriteMethod('GET', {}, `${U}?${query}`)).toBe(want);
  });

  // A proxy that decodes the path before it forwards hands the server what follows a `%3F` as a
  // query string, as the GraphQL check reads it (`urlQueryStrings`).
  it('reads an override behind an escaped ? in the path', () => {
    expect(effectiveWriteMethod('GET', {}, `${U}%3F_method=DELETE`)).toBe('DELETE');
    expect(effectiveWriteMethod('GET', {}, `${U}%253F_method=DELETE`)).toBe('DELETE');
    expect(effectiveWriteMethod('GET', {}, `${U}%3Fq=1`)).toBe('GET');
  });

  // Servers name a multipart part each by rules of their own, so no part name is read for an
  // override: every body under a multipart type counts as one a server may read one from.
  it('reads no multipart part name: every multipart body is gated as the strongest method', () => {
    const MULTI = { 'Content-Type': 'multipart/form-data; boundary=b' };
    const part = (name: string) => `--b\r\nContent-Disposition: form-data; name="${name}"\r\n\r\nDELETE\r\n--b--`;
    expect(effectiveWriteMethod('POST', MULTI, U, part('[_method]'))).toBe('DELETE');
    expect(effectiveWriteMethod('POST', MULTI, U, part('X-HTTP-Method-Override'))).toBe('DELETE');
    expect(effectiveWriteMethod('POST', MULTI, U, part('data[_method]'))).toBe('DELETE');
    expect(effectiveWriteMethod('POST', MULTI, U, part('note'))).toBe('DELETE');
    // An empty body carries nothing; the same parts under a form type are read as a form.
    expect(effectiveWriteMethod('POST', MULTI, U, '')).toBe('POST');
    expect(effectiveWriteMethod('POST', { 'Content-Type': 'application/x-www-form-urlencoded' }, U, part('note'))).toBe('POST');
  });

  // A form of naming a part that no parser known today uses, in the strict shape the gate read
  // before: a server that comes to read it so is held all the same.
  it('holds a multipart body in a naming form no parser is known to use', () => {
    const MULTI = { 'Content-Type': 'multipart/form-data; boundary=b' };
    const invented = '--b\r\nContent-Disposition: form-data; name="note"\r\nContent-Type: text/x-method-override\r\n\r\nDELETE\r\n--b--';
    expect(effectiveWriteMethod('POST', MULTI, U, invented)).toBe('DELETE');
    expect(bodyOverrideUnread('POST', MULTI, U, invented)).toBe(true);
    expect(writeMethodsShown('POST', MULTI, U, invented)).toEqual(['POST']);
    expect(writeMethodShown('POST', MULTI, U, invented)).toBe('POST');
    // CONTROL: the same body as a form names nothing, and nothing is unread.
    expect(bodyOverrideUnread('POST', { 'Content-Type': 'application/x-www-form-urlencoded' }, U, invented)).toBe(false);
  });
});

describe('writeMethodsNamed', () => {
  it.each([
    ['PATCH', {}, U, ['PATCH']],
    [' patch ', {}, U, ['PATCH']],
    ['POST', { 'X-HTTP-Method-Override': 'PATCH' }, U, ['PATCH', 'POST']],
    ['POST', { 'x-method-override': 'patch' }, `${U}?_method=PUT`, ['PATCH', 'POST', 'PUT']],
    ['GET', { 'X-HTTP-Method': 'POST' }, U, ['POST']],
    ['POST', { 'X-HTTP-Method-Override': 'GET' }, U, ['POST']],
    ['GET', {}, U, []],
    ['POST', { 'X-Other': 'DELETE' }, U, ['POST']],
    ['POST', { 'X-HTTP-Method-Override': 'FOO' }, U, ['POST']],
  ] as const)('%s with %j at %s names %j', (method, headers, url, expected) => {
    expect(writeMethodsNamed(method, { ...headers }, url)).toEqual(expected);
  });

  it('names a write the body raises, and none for a GET whose body is not sent', () => {
    const J = { 'content-type': 'application/json' };
    expect(writeMethodsNamed('POST', J, U, '{"_method":"PUT"}')).toEqual(['POST', 'PUT']);
    expect(writeMethodsNamed('POST', { 'content-type': 'application/x-www-form-urlencoded' }, U, '_method=PATCH')).toEqual(['PATCH', 'POST']);
    expect(writeMethodsNamed('POST', J, U, '{"_method":"DELETE",')).toEqual(['DELETE', 'POST']);
    expect(writeMethodsNamed('GET', J, U, '{"_method":"DELETE"}')).toEqual([]);
    expect(writeMethodsNamed('POST', J, U, '{"note":"x"}')).toEqual(['POST']);
  });
});

describe('effectiveWriteMethod reads a top-level `_method` field of the body', () => {
  const FORM = { 'Content-Type': 'application/x-www-form-urlencoded' };
  const JSON_T = { 'content-type': 'application/json; charset=utf-8' };
  const MULTI = { 'Content-Type': 'multipart/form-data; boundary=b' };
  it.each([
    ['form field', FORM, 'name=a&_method=DELETE', 'DELETE'],
    ['form field, percent-encoded name', FORM, '%5Fmethod=delete', 'DELETE'],
    ['form field asking for less', FORM, '_method=GET', 'POST'],
    ['form key nested in brackets', FORM, 'data[_method]=DELETE', 'POST'],
    ['form value that mentions it', FORM, 'note=_method%3DDELETE', 'POST'],
    ['JSON field', JSON_T, '{"_method":"PATCH"}', 'PATCH'],
    ['JSON field, escaped name', JSON_T, '{"_\\u006dethod":"DELETE"}', 'DELETE'],
    ['JSON field nested', JSON_T, '{"item":{"_method":"DELETE"}}', 'POST'],
    ['JSON field that only ends in method', JSON_T, '{"payment_method":"DELETE"}', 'POST'],
    ['JSON array at the top', JSON_T, '[{"_method":"DELETE"}]', 'POST'],
    ['JSON +json media type', { 'Content-Type': 'application/vnd.api+json' }, '{"_method":"DELETE"}', 'DELETE'],
    ['JSON that does not parse and mentions it', JSON_T, '{"_method":"DELETE",', 'DELETE'],
    ['JSON that does not parse and does not mention it', JSON_T, '{"a":1,', 'POST'],
    ['multipart that mentions it', MULTI, '--b\r\nContent-Disposition: form-data; name="_method"\r\n\r\nDELETE\r\n--b--', 'DELETE'],
    ['multipart that does not', MULTI, '--b\r\nContent-Disposition: form-data; name="file"\r\n\r\nx\r\n--b--', 'DELETE'],
    ['no type, JSON body', {}, '{"_method":"DELETE"}', 'DELETE'],
    ['no type, form body', {}, '_method=DELETE', 'DELETE'],
    ['no type, text that mentions it', {}, 'set _method to DELETE', 'POST'],
    ['empty body', JSON_T, '', 'POST'],
    ['form key PHP reads as _method', FORM, '.method=DELETE', 'DELETE'],
    ['form key with a leading space, which PHP drops', FORM, '+method=DELETE', 'POST'],
    ['form key as an array', FORM, '_method[]=DELETE', 'DELETE'],
    ['form key as an indexed array', FORM, '_method[0]=delete', 'DELETE'],
    ['form key in capitals', FORM, '_METHOD=DELETE', 'DELETE'],
    ['form key with an unclosed bracket, read as _method on purpose (PHP reads _method_x)', FORM, '_method[x=DELETE', 'DELETE'],
    ['JSON with a stray close tag a repair strips before sending', JSON_T, '{"_method":"DELETE"}</body>', 'DELETE'],
    ['JSON-like type a server reads as JSON', { 'Content-Type': 'application/json-seq' }, '{"_method":"DELETE"}</body>', 'DELETE'],
    ['JSON that does not parse, method name escaped', JSON_T, '{"_\\u006dethod":"DELETE"}</body>', 'DELETE'],
    ['no type, JSON that does not parse', {}, '{"_method":"DELETE"', 'DELETE'],
    ['form type whose parameter names JSON', { 'Content-Type': 'application/x-www-form-urlencoded; v=/json' }, '{"_method":"DELETE"}', 'DELETE'],
    ['two types, a JSON string the form read splits', { 'Content-Type': 'application/x-www-form-urlencoded,application/vnd.x+json' }, '"&_method=DELETE&"', 'DELETE'],
    ['two Content-Type headers', { 'content-type': 'text/plain', 'Content-Type': 'application/json' }, '{"_method":"DELETE"', 'DELETE'],
    ['multipart name in RFC 2231 form', MULTI, "--b\r\nContent-Disposition: form-data; name*=utf-8''_%6Dethod\r\n\r\nDELETE\r\n--b--", 'DELETE'],
    ['multipart that mentions it only in a file', MULTI, '--b\r\nContent-Disposition: form-data; name="file"\r\n\r\nuse _method=DELETE\r\n--b--', 'DELETE'],
    ['no type, a non-method only the other parser finds', {}, '_method=Looks+safe', 'POST'],
    ['multipart name in numbered RFC 2231 pieces', MULTI, '--b\r\nContent-Disposition: form-data; name*0="_me"; name*1="thod"\r\n\r\nDELETE\r\n--b--', 'DELETE'],
    ['multipart header folded onto a second line', MULTI, '--b\r\nContent-Disposition: form-data;\r\n name="_method"\r\n\r\nDELETE\r\n--b--', 'DELETE'],
    ['multipart part with a longer name', MULTI, '--b\r\nContent-Disposition: form-data; name="payment_method"\r\n\r\npm_1\r\n--b--', 'DELETE'],
    ['multipart name with a backslash escape', MULTI, '--b\r\nContent-Disposition: form-data; name="\\_m\\ethod"\r\n\r\nDELETE\r\n--b--', 'DELETE'],
    ['multipart name pieces out of order', MULTI, '--b\r\nContent-Disposition: form-data; name*1="thod"; name*0="_me"\r\n\r\nDELETE\r\n--b--', 'DELETE'],
    ['form type listed before a multipart type', { 'Content-Type': 'application/x-www-form-urlencoded, multipart/form-data; boundary=b' }, '_method=DELETE', 'DELETE'],
    ['multipart file whose name mentions it', MULTI, '--b\r\nContent-Disposition: form-data; name="file"; filename="methodology.pdf"\r\n\r\nx\r\n--b--', 'DELETE'],
    // A part header outside the one strict form is not read, whatever it names: the body counts
    // as unreadable, and the write is gated as the strongest method.
    ['multipart name in single quotes', MULTI, "--b\r\nContent-Disposition: form-data; name='file'\r\n\r\nx\r\n--b--", 'DELETE'],
    // A body declared as multipart is always read in the strict shape: a part a server names
    // from another header than a Content-Disposition makes it unread.
    ['multipart part named only by its Content-ID', MULTI, '--b\r\nContent-ID: _method\r\n\r\nDELETE\r\n--b--\r\n', 'DELETE'],
    ['multipart part with only a Content-Type', MULTI, '--b\r\nContent-Type: text/plain\r\n\r\nDELETE\r\n--b--\r\n', 'DELETE'],
    ['multipart part with two strict Content-Disposition lines', MULTI, '--b\r\nContent-Disposition: form-data; name="a"\r\nContent-Disposition: form-data; name="b"\r\n\r\nx\r\n--b--', 'DELETE'],
    // A server cuts the body at the boundary its Content-Type names.
    ['multipart part at the Content-Type boundary inside a part at the first line', { 'Content-Type': 'multipart/form-data; boundary=C' }, '--B\r\nContent-Disposition: form-data; name="note"\r\n\r\nx\r\n--C\r\nContent-ID: _method\r\n\r\nDELETE\r\n--C--\r\n--B--', 'DELETE'],
    ['multipart boundary differing only in case', { 'Content-Type': 'multipart/form-data; boundary=B' }, '--b\r\nContent-Disposition: form-data; name="note"\r\n\r\nx\r\n--b--', 'DELETE'],
    ['multipart type without a boundary', { 'Content-Type': 'multipart/form-data' }, '--b\r\nContent-Disposition: form-data; name="note"\r\n\r\nx\r\n--b--', 'DELETE'],
    ['multipart boundary named twice, differently', { 'Content-Type': 'multipart/form-data; boundary=b; boundary=c' }, '--b\r\nContent-Disposition: form-data; name="note"\r\n\r\nx\r\n--b--', 'DELETE'],
    ['multipart type sent under a Content_Type header', { Content_Type: 'multipart/form-data; boundary=b' }, '--b\r\nContent-Disposition: form-data; name="_method"\r\n\r\nDELETE\r\n--b--', 'DELETE'],
    ['multipart quoted boundary matching the first line', { 'Content-Type': 'multipart/form-data; boundary="b"' }, '--b\r\nContent-Disposition: form-data; name="note"\r\n\r\nx\r\n--b--', 'DELETE'],
    ['multipart/mixed part named only by its Content-ID', { 'Content-Type': 'multipart/mixed; boundary=B' }, '--B\r\nContent-ID: _method\r\n\r\nDELETE\r\n--B--\r\n', 'DELETE'],
    ['multipart type with a space before its slash', { 'Content-Type': 'Multipart /form-data; boundary=B' }, '--B\r\nContent-ID: _method\r\n\r\nDELETE\r\n--B--\r\n', 'DELETE'],
    ['multipart part header in a form no list names', MULTI, '--b\r\nContent-Disposition: form-data; name=\u00abfile\u00bb\r\n\r\nx\r\n--b--', 'DELETE'],
    ['NDJSON lines that hold a method value', { 'Content-Type': 'application/x-ndjson' }, '{"http.request.method":"DELETE"}\n{"b":1}', 'POST'],
    ['text in quotes that mentions the word', { 'Content-Type': 'text/plain' }, '"Quote" about the scientific method', 'POST'],
    ['JSON object whose string holds a form override', JSON_T, '{"note":"a&_method=DELETE&b"}', 'POST'],
    ['JSON array whose string holds a form override', JSON_T, '["a&_method=DELETE&b"]', 'POST'],
    ['form type first, then JSON: the form reading counts', { 'Content-Type': 'application/x-www-form-urlencoded; v=/json' }, '{"note":"a&_method=DELETE&b"}', 'DELETE'],
  ] as const)('%s', (_k, headers, body, want) => {
    expect(effectiveWriteMethod('POST', { ...headers }, U, body)).toBe(want);
  });

  it('reads no body for a GET or a HEAD, which send none', () => {
    expect(effectiveWriteMethod('GET', { 'content-type': 'application/json' }, U, '{"_method":"DELETE"}')).toBe('GET');
    expect(effectiveWriteMethod('head', { 'content-type': 'application/json' }, U, '{"_method":"DELETE"}')).toBe('HEAD');
  });

  it('refuses a body override that is not a method, a string or not', () => {
    expect(effectiveWriteMethod('POST', { 'content-type': 'application/json' }, U, '{"_method":5}')).toBeNull();
    expect(effectiveWriteMethod('POST', { 'content-type': 'application/json' }, U, '{"_method":"Looks safe"}')).toBeNull();
    expect(effectiveWriteMethod('POST', { 'content-type': 'application/x-www-form-urlencoded' }, U, '_method=my-secret-value')).toBeNull();
    expect(effectiveWriteMethod('POST', { 'Content-Type': 'application/vnd.api+json' }, U, '{"_method":"Looks safe"}'), 'a +json type').toBeNull();
    expect(effectiveWriteMethod('POST', { 'content-type': 'text/plain', 'Content-Type': 'application/json' }, U, '{"_method":"Looks safe"}'), 'the second of two types').toBeNull();
  });
});

describe('a body the gate cannot read is gated as a DELETE', () => {
  const JSON_CT = { 'content-type': 'application/json' };
  // A server that inflates the body reads a `_method` the gate, reading the body as written, does not.
  it.each([
    ['deflate', { ...JSON_CT, 'Content-Encoding': 'deflate' }, '{"a":1}', 'DELETE'],
    ['gzip, any case and spelling', { ...JSON_CT, content_encoding: ' GZip ' }, 'x', 'DELETE'],
    ['gzip under a name read by its letters', { ...JSON_CT, 'Content.Encoding': 'gzip' }, 'x', 'DELETE'],
    ['deflate under a name read by its letters', { ...JSON_CT, ContentEncoding: 'deflate' }, '{"a":1}', 'DELETE'],
    ['identity listed before a coding', { ...JSON_CT, 'content-encoding': 'identity, br' }, '{"a":1}', 'DELETE'],
    ['identity alone', { ...JSON_CT, 'Content-Encoding': 'identity' }, '{"a":1}', 'POST'],
    ['identity in capitals', { ...JSON_CT, 'Content-Encoding': ' IDENTITY ' }, '{"a":1}', 'POST'],
    ['an empty value', { ...JSON_CT, 'Content-Encoding': '' }, '{"a":1}', 'POST'],
    ['no body to read', { ...JSON_CT, 'Content-Encoding': 'deflate' }, '', 'POST'],
    ['gzip on a form', { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Encoding': 'gzip' }, 'a=1', 'DELETE'],
    ['identity first, then a coding in a second header', { ...JSON_CT, 'content-encoding': 'identity', 'Content-Encoding': 'gzip' }, '{"a":1}', 'DELETE'],
    ['a coding first, then identity in a second header', { ...JSON_CT, 'Content-Encoding': 'gzip', 'content-encoding': 'identity' }, '{"a":1}', 'DELETE'],
  ] as const)('Content-Encoding: %s', (_k, headers, body, want) => {
    expect(effectiveWriteMethod('POST', { ...headers }, U, body)).toBe(want);
  });

  it('reads no body for a GET, whatever its encoding', () => {
    expect(effectiveWriteMethod('GET', { 'Content-Encoding': 'deflate' }, U, 'x')).toBe('GET');
  });

  // `JSON.parse` keeps the last of two equal keys; a parser that keeps the first reads another method.
  it.each([
    ['twice, the weaker one last', '{"_method":"DELETE","_method":"PATCH"}', 'DELETE'],
    ['twice, the same value', '{"_method":"PATCH","_method":"PATCH"}', 'DELETE'],
    ['twice, once escaped', '{"_method":"DELETE","_\\u006dethod":"PATCH"}', 'DELETE'],
    ['once at the top and once nested', '{"item":{"_method":"DELETE"},"_method":"PATCH"}', 'PATCH'],
    ['twice, in two nested objects', '{"a":{"_method":"x"},"b":{"_method":"y"}}', 'POST'],
    ['in two cases, both read', '{"_method":"PATCH","_METHOD":"PUT"}', 'PUT'],
    ['twice, with a space before the colon', '{"_method" :"DELETE","_method" :"PATCH"}', 'DELETE'],
    ['twice, in capitals', '{"_METHOD":"DELETE","_METHOD":"PATCH"}', 'DELETE'],
  ] as const)('a JSON `_method` key %s', (_k, body, want) => {
    expect(effectiveWriteMethod('POST', { ...JSON_CT }, U, body)).toBe(want);
  });

  it('reads every charset of two Content-Type headers', () => {
    expect(effectiveWriteMethod('POST', { 'content-type': 'application/json; charset=utf-8', 'Content-Type': 'application/json; charset=utf-16' }, U, '{"a":1}')).toBe('DELETE');
  });

  it('reads a doubled key without a Content-Type too', () => {
    expect(effectiveWriteMethod('POST', {}, U, '{"_method":"DELETE","_method":"PATCH"}')).toBe('DELETE');
  });

  // The body goes out as UTF-8; a server that decodes it in another charset reads other characters.
  it.each([
    ['utf-16le', 'application/json; charset=utf-16le', 'DELETE'],
    ['quoted UTF-16', 'application/json; charset="UTF-16"', 'DELETE'],
    ['utf-7', 'application/x-www-form-urlencoded; charset=utf-7', 'DELETE'],
    ['utf-8', 'application/json; charset=utf-8', 'POST'],
    ['UTF-8 in capitals', 'application/json; Charset=UTF-8', 'POST'],
    ['quoted utf-8', 'application/json; charset="utf-8"', 'POST'],
    ['spaces around the equals sign', 'application/json; charset = utf-16', 'DELETE'],
    ['utf-8, then utf-16 in the same header', 'application/json; charset=utf-8; charset=utf-16', 'DELETE'],
    ['utf-16 without a semicolon before it', 'application/json,charset=utf-16', 'DELETE'],
    ['RFC 2231 form', "application/json; charset*=utf-16''", 'DELETE'],
    ['RFC 2231 numbered form', 'application/json; charset*0=utf-16', 'DELETE'],
    ['RFC 2231 numbered form, two digits', 'application/json; charset*10=utf-16', 'DELETE'],
    ['RFC 2231 numbered and extended form', "application/json; charset*0*=utf-16''", 'DELETE'],
    ['utf-16, then utf-8 in the same header', 'application/json; charset=utf-16; charset=utf-8', 'DELETE'],
    ['us-ascii', 'application/x-www-form-urlencoded; charset=us-ascii', 'DELETE'],
    ['ascii, which a decoder may read with the high bit dropped', 'application/x-www-form-urlencoded; charset=ascii', 'DELETE'],
    ['iso-8859-1', 'application/x-www-form-urlencoded; charset=iso-8859-1', 'POST'],
    ['latin1', 'application/x-www-form-urlencoded; charset=latin1', 'POST'],
    ['windows-1252', 'application/x-www-form-urlencoded; charset=windows-1252', 'POST'],
    ['utf8, without the hyphen', 'application/json; charset=utf8', 'POST'],
  ] as const)('charset %s', (_k, contentType, want) => {
    expect(effectiveWriteMethod('POST', { 'Content-Type': contentType }, U, '{"a":1}')).toBe(want);
  });
});

// Every reading of the body costs time in its size, and the gate reads it about
// ten times per call. Past the bound it is not read at all, and counts as unreadable.
describe('a body larger than the gate reads', () => {
  const MULTIPART = { 'content-type': 'multipart/form-data; boundary=b' };
  const FORM = { 'content-type': 'application/x-www-form-urlencoded' };
  /** A form body whose content costs the form reading most (many escapes), `bytes` long. */
  const slowForm = (bytes: number): string => {
    const head = 'note=';
    const body = head + '%3B'.repeat(Math.floor((bytes - head.length) / 3));
    return body + 'x'.repeat(bytes - body.length);
  };

  it('gates a part header outside the strict form as a DELETE, however short', () => {
    expect(effectiveWriteMethod('POST', MULTIPART, U, 'content-disposition: form-data; ; ; name="note"\r\n\r\nhello')).toBe('DELETE');
  });
  /** A JSON body `bytes` long whose `_method` is not a method: read, the request is refused (null). */
  const notAMethod = (bytes: number, pad = 'x'): string => {
    const open = '{"_method":"NOPE","pad":"';
    const close = '"}';
    const n = Math.floor((bytes - open.length - close.length) / new TextEncoder().encode(pad).byteLength);
    const body = open + pad.repeat(n) + close;
    return body + ' '.repeat(bytes - new TextEncoder().encode(body).byteLength);
  };

  it('reads a body of exactly the bound as before', () => {
    const body = slowForm(GATE_READ_MAX_BYTES);
    expect(new TextEncoder().encode(body).byteLength).toBe(GATE_READ_MAX_BYTES);
    expect(effectiveWriteMethod('POST', FORM, U, body)).toBe('POST');
    expect(writeMethodsNamed('POST', FORM, U, body)).toEqual(['POST']);
  });

  it('gates a body one byte over the bound as a DELETE', () => {
    const body = slowForm(GATE_READ_MAX_BYTES + 1);
    expect(effectiveWriteMethod('POST', FORM, U, body)).toBe('DELETE');
    expect(writeMethodsNamed('POST', FORM, U, body)).toEqual(['DELETE', 'POST']);
    // Shown as what it names: the DELETE is the unread body's, not the request's.
    expect(bodyOverrideUnread('POST', FORM, U, body)).toBe(true);
    expect(writeMethodsShown('POST', FORM, U, body)).toEqual(['POST']);
  });

  it('does not read a body over the bound at all', () => {
    // Read, the `_method` that is no method refuses the request; past the bound nothing reads it.
    const at = notAMethod(GATE_READ_MAX_BYTES);
    expect(effectiveWriteMethod('POST', { 'content-type': 'application/json' }, U, at)).toBeNull();
    const over = notAMethod(GATE_READ_MAX_BYTES + 1);
    expect(effectiveWriteMethod('POST', { 'content-type': 'application/json' }, U, over)).toBe('DELETE');
  });

  it('counts the bytes sent, not the characters', () => {
    // Fewer characters than the bound, more bytes once encoded as UTF-8.
    const body = notAMethod(GATE_READ_MAX_BYTES + 2, 'ü');
    expect(body.length).toBeLessThan(GATE_READ_MAX_BYTES);
    expect(effectiveWriteMethod('POST', { 'content-type': 'application/json' }, U, body)).toBe('DELETE');
  });

  it('bounds each reading of a repaired body on its own', () => {
    const small = '{"a":1}';
    expect(effectiveWriteMethod('POST', { 'content-type': 'application/json' }, U, [small, notAMethod(GATE_READ_MAX_BYTES + 1)])).toBe('DELETE');
  });
});

describe('the body read as given and as sent', () => {
  const JSON_CT = { 'content-type': 'application/json' };
  it('counts an override that only the repaired reading names', () => {
    const readings = ['{"_method":"PUT"}</parameter>', '{"_method":"PUT"}'];
    expect(writeMethodsNamed('POST', JSON_CT, U, readings[0])).toEqual(['DELETE', 'POST']);
    expect(writeMethodsNamed('POST', JSON_CT, U, readings)).toEqual(['DELETE', 'POST', 'PUT']);
    expect(effectiveWriteMethod('POST', JSON_CT, U, readings)).toBe('DELETE');
    expect(effectiveWriteMethod('POST', JSON_CT, U, ['{"_method":"PATCH"', '{"_method":"PATCH"}'])).toBe('DELETE');
    expect(effectiveWriteMethod('POST', JSON_CT, U, ['{"a":1}', '{"_method":"PATCH"}'])).toBe('PATCH');
  });

  it('refuses when any reading names a value that is not a method, and reads no body on a GET', () => {
    expect(effectiveWriteMethod('POST', JSON_CT, U, ['{"a":1}', '{"_method":"nope"}'])).toBeNull();
    expect(writeMethodsNamed('GET', JSON_CT, U, ['{"_method":"DELETE"}', '{"_method":"PUT"}'])).toEqual([]);
  });
});

describe('retargetingHeader', () => {
  it('finds each header a server or proxy routes on, whatever its case, and no other', () => {
    for (const name of ['HoSt', 'X-Host', 'x-forwarded-host', 'Forwarded', 'X-Original-URL', 'x-rewrite-url']) {
      expect(retargetingHeader({ accept: 'x', [name]: 'y' })).toBe(name);
    }
    expect(retargetingHeader({ 'x-hosting': 'x', 'content-type': 'y' })).toBeUndefined();
  });

  it('finds a member of a routing family it does not name, and leaves the client and API selectors alone', () => {
    for (const name of ['X-Original-Host', 'X-Forwarded-Server', 'X-Forwarded-Prefix', 'x-forwarded-proto', 'X-Original-URI', 'X-Rewrite-Host', ' X-Forwarded-Port ', 'X-Forwarded']) {
      expect(retargetingHeader({ accept: 'x', [name]: 'y' }), name).toBe(name);
    }
    for (const name of ['X-Forwarded-For', 'X-RapidAPI-Host', 'X-Originating-IP', 'X-Originator', 'X-Rewritten', 'Foo-X-Forwarded-Host']) {
      expect(retargetingHeader({ [name]: 'y' }), name).toBeUndefined();
    }
  });
});

describe('a header name read the way a CGI-style server reads it', () => {
  // PHP-FPM maps `-` and `_` alike to `HTTP_X_…`, so an underscore spelling is the same header.
  it('reads an underscore spelling of an override or a routing header as that header', () => {
    expect(effectiveWriteMethod('GET', { X_HTTP_Method_Override: 'DELETE' }, U)).toBe('DELETE');
    expect(effectiveWriteMethod('POST', { 'x_method-override': 'PUT' }, U)).toBe('PUT');
    expect(retargetingHeader({ X_Forwarded_Host: 'y' })).toBe('X_Forwarded_Host');
    expect(retargetingHeader({ x_host: 'y' })).toBe('x_host');
    expect(retargetingHeader({ X_Forwarded_For: 'y' }), 'the client, not the target').toBeUndefined();
    expect(effectiveWriteMethod('GET', { X_Api_Key: 'DELETE' }, U), 'an ordinary name').toBe('GET');
  });

  // A proxy or a CGI bridge may map other spellings onto one name: a name is read by its letters and digits.
  it.each(['X.HTTP.Method.Override', 'X HTTP Method Override', 'XHTTPMethodOverride', 'x-http_method.override', 'X~Method~Override', 'x.http.method'])(
    'reads %s as a method override', (name) => {
      expect(effectiveWriteMethod('GET', { [name]: 'DELETE' }, U)).toBe('DELETE');
      expect(isRequestShapingHeaderName(name)).toBe(true);
    });

  it.each(['Content.Type', 'Content Type', 'ContentType', 'CONTENT~TYPE', 'content-_type'])('reads %s as the Content-Type, every way', (name) => {
    const PRODUCT = 'https://shop.example.com/wp-json/wc/v3/products/5';
    expect(effectiveWriteMethod('POST', { [name]: 'application/json' }, U, '{"x":"&_method=DELETE&y=","z":1}')).toBe('DELETE');
    expect(isOutboundEffectFieldWrite(PRODUCT, 'PUT', '{"description":"?a=1&type=pdf"}', { 'Content-Type': 'application/json', [name]: 'application/json' })).toBe(true);
    expect(isOutboundEffectFieldWrite('https://shop.example.com/wp-json/wc/v3/orders/5', 'POST', 'Content-Disposition', { [name]: 'text/plain' })).toBe(true);
    expect(isRequestShapingHeaderName(name)).toBe(true);
  });

  it('keeps the flow of a plain Content-Type and of a name that only looks like one', () => {
    const PRODUCT = 'https://shop.example.com/wp-json/wc/v3/products/5';
    expect(effectiveWriteMethod('POST', { 'Content-Type': 'application/json' }, U, '{"x":"&_method=DELETE&y=","z":1}')).toBe('POST');
    expect(isOutboundEffectFieldWrite(PRODUCT, 'PUT', '{"description":"?a=1&type=pdf"}', { ' content-type ': 'application/json' })).toBe(false);
    for (const name of ['X-Content-Type-Options', 'Content-Typed', 'X-HTTP-Method-Overrides', 'X-Method']) {
      expect(effectiveWriteMethod('GET', { [name]: 'DELETE' }, U), name).toBe('GET');
      expect(isRequestShapingHeaderName(name), name).toBe(false);
    }
  });

  it.each(['X.Forwarded.Host', 'X Forwarded Host', 'XForwardedHost', 'x-forwarded_host', 'X~Original~URL', 'x.rewrite.url', 'H.O.S.T', 'X.Host', 'For_Warded', 'x-forwarded.proto', 'X.Forwarded', 'X-HTTP-Host-Override', 'x_http.host_override'])(
    'reads %s as a header that re-targets the request', (name) => {
      expect(retargetingHeader({ accept: 'x', [name]: 'y' })).toBe(name);
      expect(isRequestShapingHeaderName(name)).toBe(true);
    });

  // `X-Forwarded.For` and `X-Forwarded-For.` were read as a routing family member before; by their
  // letters they are the client address, which is all a bridge that maps them can make of them.
  it.each(['X.Forwarded.For', 'XForwardedFor', 'x_forwarded-for', 'X-Forwarded.For', 'X-Forwarded-For.', 'X.RapidAPI.Host', 'XRapidAPIHost', 'x_rapidapi_host'])(
    'keeps the flow of the client address and of the gateway host header, spelt %s', (name) => {
      expect(retargetingHeader({ accept: 'x', [name]: 'y' })).toBeUndefined();
      expect(isRequestShapingHeaderName(name)).toBe(false);
    });

  // A family is a prefix of the letters, so a name that only starts like one counts; one that only
  // shares the first letters with a family word, or holds a routing name further in, does not.
  it('decides the names that share a prefix with a routing header on purpose', () => {
    for (const name of ['X-Origin-Allowed', 'X-Forward-Edge', 'X-Re-Write-Id', 'X-Forwarded-For-Host', 'X-Forwarded-Fort']) {
      expect(retargetingHeader({ [name]: 'y' }), name).toBe(name);
    }
    for (const name of ['X-Hosting', 'Hostname', 'X-Host-Name', 'X-Originating-IP', 'X-Originator', 'X-Rewritten', 'Foo-X-Forwarded-Host', 'X-Forward', 'Forwarded-By']) {
      expect(retargetingHeader({ [name]: 'y' }), name).toBeUndefined();
    }
  });

  it('names a credential slot that would shape the request, in any spelling, and no ordinary one', () => {
    for (const name of ['X-HTTP-Method-Override', 'x_http_method', ' X-Method-Override ', 'Host', 'X_Forwarded_Host', 'X-Original-URL', 'Content-Type', 'content_type', 'Content-Encoding', 'content_encoding', ' CONTENT-ENCODING ', 'Content.Encoding', 'ContentEncoding']) {
      expect(isRequestShapingHeaderName(name), name).toBe(true);
    }
    for (const name of ['X-Api-Key', 'X_Api_Key', 'Authorization', 'X-Shopify-Access-Token', 'X-Forwarded-For', 'X-RapidAPI-Host', 'Content-Length', 'Content-Encodings', 'Accept-Encoding']) {
      expect(isRequestShapingHeaderName(name), name).toBe(false);
    }
  });
});

describe('effectiveWriteMethod refuses an override that is not a method', () => {
  it.each([
    ['header words', { 'X-HTTP-Method-Override': 'Looks safe: read only' }, 'https://h.example/a'],
    ['query value', {}, 'https://h.example/a?_method=my-secret-value'],
    ['digits', { 'x-method-override': 'DELETE1' }, 'https://h.example/a'],
  ] as const)('%s → null', (_k, headers, url) => {
    expect(effectiveWriteMethod('POST', { ...headers }, url)).toBeNull();
  });
});

describe('normalizeWritePath', () => {
  it.each([
    ['/a/b', '/a/b', false],
    ['/A//B/', '/a/b', false],
    ['/a/%73end', '/a/send', false],
    ['/a%2Fsend', '/a/send', false],
    ['/a/send;x=1/b', '/a/send/b', false],
    // A dot segment reaches this only from an encoded slash (WHATWG resolved the rest).
    ['/a/./b/../send', '/a/send', true],
    ['/a/%2e%2e/send', '/send', true],
    ['/a/1%5Csend', '/a/1/send', false],
    ['/a/send%00', '/a/send\u0000', true],
    ['/a/send%20', '/a/send ', true],
    ['/a/%C5%BFend', '/a/\u017fend', true],
    ['/a/%2573end', '/a/%73end', true],
    ['/a/%E0%A4%A', '/a/%e0%a4%a', true],
  ])('%s → %s (ambiguous %s)', (input, path, ambiguous) => {
    expect(normalizeWritePath(input)).toEqual({ path, ambiguous });
  });
});

describe('isOutboundEffectWrite', () => {
  it.each([
    ['https://api.bexio.com/2.0/kb_invoice/1/send', 'POST', true],
    ['https://api.bexio.com/2.0/kb_invoice/1/issue', 'PUT', true],
    ['https://API.BEXIO.COM./2.0/kb_invoice/1/send', 'POST', true],
    ['https://api.bexio.com/2.0/kb_invoice/1/%2573end', 'POST', true],
    ['https://api.bexio.com/2.0/kb_invoice/1/send.json', 'POST', true],
    ['https://api.bexio.com/2.0/kb_invoice/1/send/x%2F..%2F..', 'POST', true],
    ['https://api.bexio.com/2.0/kb_invoice/1%5Csend', 'POST', true],
    ['https://api.bexio.com/2.0/kb_invoice/1/%C4%B1ssue', 'POST', true],
    ['https://api.bexio.com/2.0/kb_invoice/1/send', 'GET', false],
    ['https://api.bexio.com/2.0/kb_invoice/1/send:x', 'POST', true],
    ['https://api.bexio.com/2.0/kb_invoice/1/send-', 'POST', true],
    ['https://api.bexio.com/2.0/kb_invoice/1/send,', 'POST', true],
    ['https://api.bexio.com/2.0/kb_invoice/1/send_', 'POST', true],
    ['https://api.bexio.com/2.0/kb_invoice/1/issue~1', 'POST', true],
    ['https://api.bexio.com/2.0/kb_invoice/1/sender', 'POST', false],
    ['https://api.bexio.com/2.0/kb_invoice/1/send2', 'POST', false],
    ['https://api.bexio.com/2.0/kb_invoice/1/cancellation', 'POST', false],
    ['https://api.bexio.com/2.0/contact', 'POST', false],
    ['https://other.example/2.0/kb_invoice/1/send', 'POST', false],
    ['https://other.example/%2573end', 'POST', false],
  ])('%s %s → %s', (url, method, want) => {
    expect(isOutboundEffectWrite(url, method)).toBe(want);
  });

  // bexio's action paths with an effect, as its OpenAPI specification 3.0.0 names them, and the
  // writes it names that create or copy a draft, record a payment received, or archive.
  it.each([
    ['POST', '/2.0/kb_invoice/1/kb_reminder/2/send', true],
    ['POST', '/2.0/kb_offer/1/send', true],
    ['POST', '/2.0/kb_delivery/1/issue', true],
    ['POST', '/2.0/kb_offer/1/reissue', true],
    ['POST', '/2.0/kb_invoice/1/revert_issue', true],
    ['POST', '/2.0/kb_offer/1/revertIssue', true],
    ['POST', '/2.0/kb_invoice/1/cancel', true],
    ['POST', '/4.0/banking/payments/0b3e/cancel', true],
    ['PUT', '/4.0/purchase/bills/0b3e/bookings/BOOKED', true],
    ['PUT', '/4.0/expenses/0b3e/bookings/DRAFT', true],
    ['POST', '/2.0/kb_offer/1/accept', true],
    ['POST', '/2.0/kb_offer/1/reject', true],
    ['POST', '/2.0/kb_invoice/1/mark_as_sent', true],
    ['POST', '/2.0/kb_invoice/1/kb_reminder/2/mark_as_unsent', true],
    ['POST', '/4.0/banking/payments', true],
    ['PUT', '/4.0/purchase/outgoing-payments', true],
    ['POST', '/4.0/purchase/outgoing-payments', true],
    ['POST', '/2.0/kb_invoice/1/copy', false],
    ['POST', '/2.0/kb_offer/1/invoice', false],
    ['POST', '/2.0/kb_order/1/delivery', false],
    ['POST', '/2.0/kb_invoice/1/payment', false],
    ['POST', '/2.0/pr_project/1/archive', false],
    ['POST', '/4.0/purchase/bills/0b3e/actions', false],
    // Ordinary resources whose names share letters with an action at its length (`contact_group`
    // has `_` where `reissue` ends): an action counts only as whole runs of letters and digits,
    // and `pre_send.json` has `send` as one.
    ['POST', '/2.0/contact_group', false],
    ['POST', '/2.0/kb_invoice/1/kb_position_text', false],
    ['POST', '/2.0/client_service', false],
    ['POST', '/3.0/purchase_orders', false],
    ['POST', '/2.0/kb_invoice/1/pre_send.json', true],
  ] as const)('bexio %s %s → %s', (method, path, want) => {
    expect(isOutboundEffectWrite(`https://api.bexio.com${path}`, method)).toBe(want);
  });
});

describe('bodyFieldNames', () => {
  it('names JSON keys, never values', () => {
    const out = bodyFieldNames(JSON.stringify({ email: 'CANARY', amount: 5 }));
    expect(out).toBe('fields "email", "amount"');
  });
  it('names form keys, decoded', () => {
    expect(bodyFieldNames('first+name=CANARY&b=2')).toBe('fields "first name", "b"');
  });
  it('makes a name single-line and clips count and length', () => {
    const many = Object.fromEntries(Array.from({ length: 15 }, (_, i) => [`k${i}`, i]));
    expect(bodyFieldNames(JSON.stringify(many))).toMatch(/"k11" and 3 more$/);
    expect(bodyFieldNames(JSON.stringify({ 'a\nb\u202Ec': 1 }))).toBe('fields "a bc"');
    expect(bodyFieldNames(JSON.stringify({ ['x'.repeat(60)]: 1 }))).toBe(`fields "${'x'.repeat(40)}…"`);
  });
  it('describes any other body by its size', () => {
    expect(bodyFieldNames('[1,2]')).toBe('body of 5 bytes');
    expect(bodyFieldNames('plain text')).toBe('body of 10 bytes');
    expect(bodyFieldNames(undefined)).toBe('no body');
    expect(bodyFieldNames('{}')).toBe('empty object');
  });
});

describe('pathForQuestion', () => {
  it('keeps the query keys, drops their values, and masks before it clips', () => {
    expect(pathForQuestion('https://h.example/v1/SECRET/x?a=1&b=CANARY&a=2', (t) => t.replaceAll('SECRET', '[s]')))
      .toBe('/v1/[s]/x?a=…&b=…');
  });
});

describe('effectiveWriteMethod refuses a method outside the known set', () => {
  it('whatever the schema offered', () => {
    expect(effectiveWriteMethod('Looks safe', {}, 'https://h.example/a')).toBeNull();
    expect(effectiveWriteMethod('propfind', {}, 'https://h.example/a')).toBe('PROPFIND');
  });
});

describe('masking reaches a secret the encoding hides (270, delta D2, D3)', () => {
  const mask = (secret: string) => (t: string) => t.replaceAll(secret, '[s]');
  it('a malformed % elsewhere in the path does not leave a secret encoded and unmasked', () => {
    expect(pathForQuestion('https://h.example/a%20b/%zz', mask('a b'))).toBe('/[s]/%zz');
  });
  it('a form field name is masked before + turns into a space', () => {
    expect(bodyFieldNames('ab+cd=1&x=2', mask('ab+cd'))).toBe('fields "[s]", "x"');
  });
});

describe('bodyForQuestion (N12-4)', () => {
  const none = (t: string) => t;
  it('indents a canonical JSON body', () => {
    expect(bodyForQuestion('{"a":1,"b":[2]}', none)).toEqual({ text: '{\n  "a": 1,\n  "b": [\n    2\n  ]\n}', escapedSecret: false });
    expect(bodyForQuestion('{ "a" : 1 }', none)).toEqual({ text: '{\n  "a": 1\n}', escapedSecret: false });
  });
  it('shows a non-canonical JSON body as it is sent', () => {
    expect(bodyForQuestion('{"a":"\\u0041"}', none)).toEqual({ text: '{"a":"\\u0041"}', escapedSecret: false });
    expect(bodyForQuestion('{"a":1,"a":2}', none)).toEqual({ text: '{"a":1,"a":2}', escapedSecret: false });
  });
  it('masks each decoded string of a canonical body, and refuses an escaped secret in another', () => {
    const mask = (t: string) => t.replaceAll('s"x', '[s]');
    expect(bodyForQuestion(JSON.stringify({ k: 's"x' }), mask)).toEqual({ text: '{\n  "k": "[s]"\n}', escapedSecret: false });
    expect(bodyForQuestion('{"k":"\\u0073\\"x"}', mask)).toEqual({ unshowable: 'escaped-secret' });
  });
  const FORM = 'application/x-www-form-urlencoded; charset=utf-8';
  it('shows a form body one pair per line, masked raw and decoded', () => {
    const mask = (t: string) => t.replaceAll('a+b', '[s]');
    expect(bodyForQuestion('x=a+b&y=%41', mask, FORM)).toEqual({ text: 'x = [s]\ny = A', escapedSecret: false });
  });
  it('masks a form body WHOLE before cutting it, so a secret holding = or & stays one value', () => {
    const mask = (t: string) => t.replaceAll('k=v&w', '[s]');
    const shown = bodyForQuestion('token=k=v&w&n=1', mask, FORM);
    expect(shown).toEqual({ text: 'token = [s]\nn = 1', escapedSecret: false });
  });
  it('shows a form-shaped body pair by pair ONLY when it is sent as a form', () => {
    expect(bodyForQuestion('x=a+b', none, 'text/plain')).toEqual({ text: 'x=a+b', escapedSecret: false });
    expect(bodyForQuestion('x=a+b', none)).toEqual({ text: 'x=a+b', escapedSecret: false });
  });
  it('shows a line break inside a decoded form value as \\n, so it cannot add a line', () => {
    expect(bodyForQuestion('note=ok%0Aamount+%3D+1', none, FORM)).toEqual({ text: 'note = ok\\namount = 1', escapedSecret: false });
  });
  it('shows a secret written plainly in a non-canonical body masked, not refused', () => {
    const mask = (t: string) => t.replaceAll('sk-plain', '[s]');
    expect(bodyForQuestion('{"a":"sk-plain","a":"x"}', mask)).toEqual({ text: '{"a":"[s]","a":"x"}', escapedSecret: false });
    // Non-canonical without a duplicate key (`1.0` is sent, `1` would be re-serialized), so the
    // secret is still in the parsed body and only masking the TEXT first removes it.
    expect(bodyForQuestion('{"a":"sk-plain","n":1.0}', mask)).toEqual({ text: '{"a":"[s]","n":1.0}', escapedSecret: false });
    expect(bodyForQuestion('{ "a" :"sk-plain" }', mask)).toEqual({ text: '{\n  "a": "[s]"\n}', escapedSecret: false });
  });
  // The secret below, percent-encoded: the text mask does not see it, the server may decode it.
  const enc = (t: string) => [...t].map((c) => `%${c.charCodeAt(0).toString(16)}`).join('');
  const vault = (t: string) => t.replaceAll('hunter2secret', '[s]').replaceAll('Key=abcd', '[k]');
  it('refuses a body whose percent-decoded form still holds a secret, sent as any type', () => {
    expect(bodyForQuestion(`x=${enc('hunter2secret')}`, vault)).toEqual({ unshowable: 'escaped-secret' });
    expect(bodyForQuestion(`x=${enc('hunter2secret')}`, vault, 'text/plain')).toEqual({ unshowable: 'escaped-secret' });
    expect(bodyForQuestion(`x=${enc('hunter2secret')}`, vault, FORM)).toEqual({ text: 'x = [s]', escapedSecret: true });
    // Positive control on the same machinery: an encoded value that is no secret is shown.
    expect(bodyForQuestion(`x=${enc('harmless')}`, vault, 'text/plain')).toEqual({ text: `x=${enc('harmless')}`, escapedSecret: false });
  });
  it('refuses a secret whose space is sent as +, a form server reads it decoded', () => {
    const spaced = (t: string) => t.replaceAll('pass word', '[s]');
    expect(bodyForQuestion('x=pass+word', spaced, 'text/plain')).toEqual({ unshowable: 'escaped-secret' });
    expect(bodyForQuestion('x=pass+port', spaced, 'text/plain')).toEqual({ text: 'x=pass+port', escapedSecret: false });
  });
  it('refuses a non-canonical JSON body the mask turned into something no longer JSON', () => {
    const across = (t: string) => t.replaceAll('.0,"b', '[s]');
    expect(bodyForQuestion('{"a":1.0,"b":2}', across)).toEqual({ unshowable: 'escaped-secret' });
  });
  it('refuses a form whose masked secret removed its structure while another pair is encoded', () => {
    expect(bodyForQuestion(`Key=abcd&y=${enc('hunter2secret')}`, vault, FORM)).toEqual({ unshowable: 'escaped-secret' });
    expect(bodyForQuestion('Key=abcd&y=1', vault, FORM)).toEqual({ text: '[k]&y=1', escapedSecret: false });
  });
  it('refuses an escaped secret under a key a later duplicate shadows', () => {
    expect(bodyForQuestion('{"a":"\\u0068unter2secret","a":"x"}', vault)).toEqual({ unshowable: 'escaped-secret' });
    expect(bodyForQuestion('{"\\u0068unter2secret":1,"a":1.0}', vault)).toEqual({ unshowable: 'escaped-secret' });
  });
  it('shows pairs only for the form type alone, not for a list of types or a parameter naming it', () => {
    expect(bodyForQuestion('x=1', none, 'Application/X-WWW-Form-Urlencoded ; charset=utf-8')).toEqual({ text: 'x = 1', escapedSecret: false });
    expect(bodyForQuestion('x=1', none, 'text/plain, application/x-www-form-urlencoded')).toEqual({ text: 'x=1', escapedSecret: false });
    expect(bodyForQuestion('x=1', none, 'text/plain; x=application/x-www-form-urlencoded')).toEqual({ text: 'x=1', escapedSecret: false });
  });
  it('makes invisible characters visible as their code point instead of removing them', () => {
    expect(bodyForQuestion('ad\u200bmin\u2028x', none)).toEqual({ text: 'ad⟨U+200B⟩min⟨U+2028⟩x', escapedSecret: false });
  });
  it('prints a typed mark opener as its code point, so typed text never reads as the hidden character it spells', () => {
    const typed = bodyForQuestion('ad⟨U+200B⟩min', none);
    const real = bodyForQuestion('ad\u200bmin', none);
    expect(typed).toEqual({ text: 'ad⟨U+27E8⟩U+200B⟩min', escapedSecret: false });
    expect(real).toEqual({ text: 'ad⟨U+200B⟩min', escapedSecret: false });
    expect(typed).not.toEqual(real);
  });
});

describe('percent-decoding as a server reads it (F-A, F-B)', () => {
  const enc = (t: string) => [...t].map((c) => `%${c.charCodeAt(0).toString(16)}`).join('');
  const vault = (t: string) => t.replaceAll('hunter2secret', '[s]');
  const FORM = 'application/x-www-form-urlencoded';
  it('an invalid byte before an encoded secret does not hide it from the mask', () => {
    expect(bodyForQuestion(`x=%FF${enc('hunter2secret')}`, vault, 'text/plain')).toEqual({ unshowable: 'escaped-secret' });
    expect(bodyForQuestion(`x=%C3${enc('hunter2secret')}`, vault)).toEqual({ unshowable: 'escaped-secret' });
    expect(bodyForQuestion(`x=%FF${enc('hunter2secret')}`, vault, FORM)).toEqual({ text: 'x = ***', escapedSecret: true });
    expect(pathForQuestion(`https://h.example/a/%FF${enc('hunter2secret')}`, vault)).toBe('/a/***');
    // Starred, not masked: the Latin-1 reading holds the secret too, and a piece another
    // reading turns into a secret is shown as `***`.
    expect(bodyFieldNames(`%FF${enc('hunter2secret')}=1`, vault)).toBe('fields "***"');
  });
  it('positive control: an invalid byte before harmless text is shown as U+FFFD, nothing refused', () => {
    expect(bodyForQuestion(`x=%FF${enc('harmless')}`, vault, FORM)).toEqual({ text: 'x = \uFFFDharmless', escapedSecret: false });
    expect(pathForQuestion(`https://h.example/a/%FF${enc('harmless')}`, vault)).toBe('/a/\uFFFDharmless');
  });
  it('keeps a leading byte-order mark instead of dropping it', () => {
    expect(bodyForQuestion('x=%EF%BB%BFa', (t) => t, FORM)).toEqual({ text: 'x = ⟨U+FEFF⟩a', escapedSecret: false });
  });
  it('a secret percent-encoded inside a JSON string is never shown, canonical or not, value or key', () => {
    expect(bodyForQuestion(JSON.stringify({ a: enc('hunter2secret') }), vault)).toEqual({ unshowable: 'escaped-secret' });
    expect(bodyForQuestion(JSON.stringify({ [enc('hunter2secret')]: 1 }), vault)).toEqual({ unshowable: 'escaped-secret' });
    expect(bodyForQuestion(`{"a":"${enc('hunter2secret')}","n":1.0}`, vault)).toEqual({ unshowable: 'escaped-secret' });
  });
  it('positive control: encoded text that is no secret, and a plain secret, are shown in JSON', () => {
    expect(bodyForQuestion(JSON.stringify({ a: '100%25 sure', b: 'hunter2secret' }), vault)).toEqual({ text: '{\n  "a": "100%25 sure",\n  "b": "[s]"\n}', escapedSecret: false });
    expect(bodyForQuestion('{"a":"100%25 sure","n":1.0}', vault)).toEqual({ text: '{"a":"100%25 sure","n":1.0}', escapedSecret: false });
  });
});

describe('a secret is not shown in any form a server may read it in', () => {
  const enc = (t: string) => [...t].map((c) => `%${c.charCodeAt(0).toString(16).padStart(2, '0')}`).join('');
  const vault = (t: string) => t.replaceAll('hunter2secret', '[s]');
  const twice = enc(enc('hunter2secret'));
  it('encoded twice: the body is not shown, the path segment, query key and field name are starred', () => {
    expect(bodyForQuestion(`x=${twice}`, vault, 'text/plain')).toEqual({ unshowable: 'escaped-secret' });
    expect(bodyForQuestion(JSON.stringify({ a: twice }), vault)).toEqual({ unshowable: 'escaped-secret' });
    expect(pathForQuestion(`https://h.example/a/${twice}/b`, vault)).toBe('/a/***/b');
    expect(pathForQuestion(`https://h.example/a?${twice}=1&b=2`, vault)).toBe('/a?***=…&b=…');
    expect(bodyFieldNames(`${twice}=1&b=2`, vault)).toBe('fields "***", "b"');
    expect(bodyForQuestion(`x=${twice}&b=2`, vault, 'application/x-www-form-urlencoded')).toEqual({ text: 'x = ***\nb = 2', escapedSecret: true });
    expect(pathForQuestion(`https://h.example/a/${enc(twice)}/b`, vault)).toBe('/a/***/b');
  });
  it('read as Latin-1: a non-ASCII secret is not shown', () => {
    const latin = (t: string) => t.replaceAll('café-secret', '[s]');
    expect(bodyForQuestion('x=caf%E9-secret', latin, 'text/plain')).toEqual({ unshowable: 'escaped-secret' });
    expect(pathForQuestion('https://h.example/a/caf%E9-secret', latin)).toBe('/a/***');
    expect(pathForQuestion('https://h.example/a?caf%E9-secret=1&b=2', latin)).toBe('/a?***=…&b=…');
    expect(bodyFieldNames('caf%E9-secret=1&b=2', latin)).toBe('fields "***", "b"');
    expect(bodyForQuestion('x=caf%E9-secret', latin, 'application/x-www-form-urlencoded')).toEqual({ text: 'x = ***', escapedSecret: true });
  });
  it('a secret holding `=` or `&`: masked whole before the query or form body is split', () => {
    const sep = (t: string) => t.replaceAll('hunter=2secret', '[s]').replaceAll('hunter&2secret', '[s]');
    expect(bodyFieldNames('hunter=2secret=1&b=2', sep)).toBe('fields "[s]", "b"');
    expect(bodyFieldNames('hunter&2secret=1&b=2', sep)).toBe('fields "[s]", "b"');
    expect(pathForQuestion('https://h.example/a?hunter=2secret=1&b=2', sep)).toBe('/a?[s]=…&b=…');
    expect(pathForQuestion('https://h.example/a?hunter&2secret=1&b=2', sep)).toBe('/a?[s]=…&b=…');
  });
  it('read as ISO-8859-1 and as windows-1252: a byte in 0x80-0x9F is read both ways', () => {
    const c1 = (t: string) => t.replaceAll('a\u0080b-secret', '[s]');
    expect(pathForQuestion('https://h.example/a/a%80b-secret', c1)).toBe('/a/***');
    expect(bodyForQuestion('x=a%80b-secret', c1, 'text/plain')).toEqual({ unshowable: 'escaped-secret' });
    const euro = (t: string) => t.replaceAll('pass€word', '[s]');
    expect(pathForQuestion('https://h.example/a/pass%80word', euro)).toBe('/a/***');
    expect(bodyForQuestion('x=pass%80word', euro, 'text/plain')).toEqual({ unshowable: 'escaped-secret' });
  });
  // IIS and JavaScript's `unescape` read `%uXXXX` as the code unit it names: a server reading,
  // so the question must not show a secret written that way, in any piece and either hex case;
  // an upper-case `%U` as well, as the query reading takes it, since more readings only mask more.
  it('read as %uXXXX: a secret written with it is not shown, in path, query or form body', () => {
    const latin = (t: string) => t.replaceAll('café-secret', '[s]');
    for (const e of ['%u00e9', '%u00E9', '%U00e9', '%U00E9']) {
      expect(pathForQuestion(`https://h.example/a/caf${e}-secret`, latin)).toBe('/a/***');
      expect(pathForQuestion(`https://h.example/a?caf${e}-secret=1&b=2`, latin)).toBe('/a?***=…&b=…');
      expect(bodyFieldNames(`caf${e}-secret=1&b=2`, latin)).toBe('fields "***", "b"');
      expect(bodyForQuestion(`x=caf${e}-secret`, latin, 'application/x-www-form-urlencoded')).toEqual({ text: 'x = ***', escapedSecret: true });
      expect(bodyForQuestion(`x=caf${e}-secret`, latin, 'text/plain')).toEqual({ unshowable: 'escaped-secret' });
    }
    // An ASCII secret, one letter escaped; and a surrogate pair written as two escapes.
    expect(bodyForQuestion('x=%u0068unter2secret', vault, 'text/plain')).toEqual({ unshowable: 'escaped-secret' });
    expect(bodyForQuestion('x=%U0068unter2secret', vault, 'text/plain')).toEqual({ unshowable: 'escaped-secret' });
    expect(pathForQuestion('https://h.example/a/%U0068unter2secret', vault)).toBe('/a/***');
    const emoji = (t: string) => t.replaceAll('key-😀', '[s]');
    expect(pathForQuestion('https://h.example/a/key-%uD83D%uDE00', emoji)).toBe('/a/***');
    expect(pathForQuestion('https://h.example/a/key-%uD83D%UDE00', emoji)).toBe('/a/***');
  });
  it('positive control: %uXXXX that holds no secret is shown as before', () => {
    const latin = (t: string) => t.replaceAll('café-secret', '[s]');
    expect(pathForQuestion('https://h.example/a/caf%u00e9', latin)).toBe('/a/caf%u00e9');
    expect(bodyForQuestion('x=caf%u00e9', latin, 'text/plain')).toEqual({ text: 'x=caf%u00e9', escapedSecret: false });
    expect(bodyForQuestion('x=%u00zz-secret', latin, 'text/plain')).toEqual({ text: 'x=%u00zz-secret', escapedSecret: false });
    expect(pathForQuestion('https://h.example/a/caf%U00e9', latin)).toBe('/a/caf%U00e9');
    expect(bodyForQuestion('x=%U00zz-secret', latin, 'text/plain')).toEqual({ text: 'x=%U00zz-secret', escapedSecret: false });
  });
  it('a secret holding a `/`: masked whole before the split, and starred when only a reading across segments holds it', () => {
    const slash = (t: string) => t.replaceAll('hunter/2secret', '[s]');
    expect(pathForQuestion('https://h.example/x/hunter/2secret/y', slash)).toBe('/x/[s]/y');
    expect(pathForQuestion('https://h.example/x/%2568unter/2secret', slash)).toBe('/***');
  });
  it('+ read as a space without percent-decoding: a secret holding a literal %XX is not shown', () => {
    const literal = (t: string) => t.replaceAll('x%41 y', '[s]');
    expect(bodyForQuestion('v=x%41+y', literal, 'text/plain')).toEqual({ unshowable: 'escaped-secret' });
  });
  it('positive control: encoded twice but harmless is shown, decoded once as before', () => {
    const harmless = enc(enc('harmless'));
    expect(pathForQuestion(`https://h.example/a/${harmless}`, vault)).toBe(`/a/${enc('harmless')}`);
    expect(bodyFieldNames(`${harmless}=1`, vault)).toBe(`fields "${enc('harmless')}"`);
    // A secret written plainly is masked, not starred, even beside an escape: it is masked
    // before the further readings are taken, so they do not find it again.
    expect(bodyFieldNames(JSON.stringify({ 'hunter2secret%41': 1, b: 2 }), vault)).toBe('fields "[s]%41", "b"');
    expect(bodyForQuestion(`x=${harmless}`, vault, 'text/plain')).toEqual({ text: `x=${harmless}`, escapedSecret: false });
    expect(bodyForQuestion(`x=${harmless}`, vault, 'application/x-www-form-urlencoded')).toEqual({ text: `x = ${enc('harmless')}`, escapedSecret: false });
    expect(bodyForQuestion('x=caf%E9', (t) => t.replaceAll('café-secret', '[s]'), 'text/plain')).toEqual({ text: 'x=caf%E9', escapedSecret: false });
    expect(pathForQuestion('https://h.example/x/%2568unter/y', (t) => t.replaceAll('hunter/2secret', '[s]'))).toBe('/x/%68unter/y');
    expect(pathForQuestion('https://h.example/a?&a%20b=1&a+b=2&c', vault)).toBe('/a?a b=…&c=…');
  });
});

describe('carriesInlineBinary (N12-4)', () => {
  const b64 = 'QUJD'.repeat(300);
  it.each([
    [b64, true],
    [`data:image/png;base64,${b64}`, true],
    [JSON.stringify({ image: { attachment: b64 } }), true],
    [JSON.stringify({ text: 'word '.repeat(400) }), false],
    ['QUJD'.repeat(10), false],
  ])('%#', (body, want) => {
    expect(carriesInlineBinary(body)).toBe(want);
  });
});

describe('outboundEffectField', () => {
  const SHOP = 'https://shop.example.com';
  it.each([
    [`${SHOP}/wp-json/wc/v3/orders/5`, { status: 'completed' }, 'status', 'third_party_mail'],
    [`${SHOP}/wp-json/wc/v4/orders/5`, { status: 'completed' }, 'status', 'third_party_mail'],
    [`${SHOP}/index.php/wp-json/wc/v3/orders/5`, { status: 'completed' }, 'status', 'third_party_mail'],
    [`${SHOP}/api/wc/v2/orders/5`, { status: 'completed' }, 'status', 'third_party_mail'],
    [`${SHOP}/wp-json/wc-analytics/orders/5`, { status: 'completed' }, 'status', 'third_party_mail'],
    [`${SHOP}/WP-JSON/WC/V3/ORDERS/5/`, { Status: 'completed' }, 'status', 'third_party_mail'],
    [`${SHOP}/wp-json/wc/v3/orders/5`, { set_paid: true }, 'set_paid', 'money'],
    [`${SHOP}/wp-json/wc/v3/orders/5`, { note: 'x', customer_id: 7 }, 'customer_id', 'data_to_third_party'],
    [`${SHOP}/wp-json/wc/v3/customers/9`, { password: 'x' }, 'password', 'credential'],
    [`${SHOP}/wp-json/wc/v3/customers/9`, { email: 'a@example.test' }, 'email', 'credential'],
    [`${SHOP}/wp-json/wc/v3/webhooks/3`, { name: 'x' }, null, 'data_to_third_party'],
    [`${SHOP}/wp-json/wc/v3/products/batch`, { update: [] }, null, 'third_party_mail'],
    [`${SHOP}/wp-json/wc/v2/products/5/variations/batch`, { update: [] }, null, 'third_party_mail'],
    [`${SHOP}/wp-json/wc/v3/orders/batch/`, { update: [] }, null, 'third_party_mail'],
    [`${SHOP}/wp-json/wc/v1/customers/batch`, { update: [] }, null, 'third_party_mail'],
    [`${SHOP}/wp-json/wc/v3/webhooks/batch`, { update: [] }, null, 'third_party_mail'],
    ['https://api.bexio.com/4.0/banking/payments/4', { message: 'x' }, null, 'money'],
    // bexio's payment ids are uuids.
    ['https://api.bexio.com/4.0/banking/payments/0b3e5f2a-1c4d-4e8f-9a7b-2c6d8e0f1a3b', { message: 'x' }, null, 'money'],
    ['https://api.bexio.com/2.0/kb_order/4/repetition', { end: '' }, null, 'money'],
    ['https://api.bexio.com/4.0/banking/payments/%2534', { message: 'x' }, null, 'money'],
    // Ambiguous, and no entry's path matches it as written: only the ambiguity rule can claim it.
    ['https://api.bexio.com/4.0/banking/payments/4/%2573', { message: 'x' }, null, 'money'],
  ] as const)('%s with %j sets off %s (%s)', (url, body, field, effect) => {
    expect(outboundEffectField(url, body)).toMatchObject({ field, effect });
  });

  // WooCommerce sets a product's stock status from each of these on save, and a change of status
  // can mail customers who signed up for a back-in-stock notice; a variation the same way.
  const STOCK = ['stock_status', 'in_stock', 'stock_quantity', 'manage_stock', 'backorders', 'inventory_delta', 'type', 'variations'] as const;
  it.each(STOCK.flatMap((field) => [
    [`${SHOP}/wp-json/wc/v3/products/5`, field],
    [`${SHOP}/wp-json/wc/v3/products/5/variations/8`, field],
    [`${SHOP}/index.php/wp-json/wc/v2/products/5/variations/8/`, field],
    [`${SHOP}/wp-json/wc/v1/products/5`, field],
  ] as const))('%s with %s sets off a customer mail', (url, field) => {
    expect(outboundEffectField(url, { name: 'x', [field]: field === 'manage_stock' || field === 'in_stock' ? true : '5' })).toMatchObject({ field, effect: 'third_party_mail' });
  });

  it('names the effect of the field a body sets, then the effect of a meta entry the store keeps', () => {
    // A field of the body names its own effect, whichever entry of the path comes first.
    expect(outboundEffectField(`${SHOP}/wp-json/wc/v3/orders/5`, { meta_data: [{ key: '_customer_user', value: 9 }] })).toMatchObject({ field: 'meta_data', effect: 'data_to_third_party' });
    expect(outboundEffectField(`${SHOP}/wp-json/wc/v3/orders/5`, { set_paid: true, meta_data: [{ key: '_x', value: 1 }] })).toMatchObject({ field: 'set_paid', effect: 'money' });
    expect(outboundEffectField(`${SHOP}/wp-json/wc/v3/customers/9`, { meta_data: [{ key: 'wp_capabilities', value: 'x' }] })).toMatchObject({ field: 'meta_data', effect: 'credential' });
    expect(outboundEffectField(`${SHOP}/wp-json/wc/v3/products/5`, { meta_data: [{ key: '_stock', value: 5 }] })).toMatchObject({ field: 'meta_data', effect: 'third_party_mail' });
    expect(outboundEffectField(`${SHOP}/wp-json/wc/v3/products/5`, { meta_data: [{ key: 'Stock_Status', value: 'instock' }] })).toMatchObject({ field: 'stock_status' });
    expect(outboundEffectField(`${SHOP}/wp-json/wc/v3/customers/9`, { first_name: 'x', meta_data: [] })).toBeNull();
    expect(outboundEffectField(`${SHOP}/wp-json/wc/v3/orders/5`, { meta_data: [{ key: 'care_note', value: 'x' }] })).toBeNull();
  });

  it('holds a stock field written in another letter case, and says what it sets off', () => {
    expect(outboundEffectField(`${SHOP}/wp-json/wc/v3/products/5`, { Stock_Status: 'instock' })).toMatchObject({ field: 'stock_status' });
    expect(outboundEffectField(`${SHOP}/wp-json/wc/v3/products/5`, { stock_status: 'instock' })?.says).toBe('WooCommerce sets the product\'s stock status from this field, and a back-in-stock notice can email customers who signed up for it');
  });

  it.each([
    [`${SHOP}/wp-json/wc/v3/products/5`, { status: 'draft' }],
    [`${SHOP}/wp-json/wc/v3/products/5`, { name: 'x', regular_price: '9.50', description: 'x', low_stock_amount: 2 }],
    [`${SHOP}/wp-json/wc/v3/products/5/variations/8`, { regular_price: '9.50', low_stock_amount: 2 }],
    // The batch route has no id at its end; a bulk run writes one target per request.
    [`${SHOP}/wp-json/wc/v3/products/5/variations`, { stock_status: 'instock' }],
    [`${SHOP}/wp-json/wc/v3/products/5/reviews/2`, { stock_status: 'instock' }],
    [`${SHOP}/wp-json/wc/v3/orders/5`, { stock_quantity: 3 }],
    [`${SHOP}/wp-json/wc/v3/orders/5`, { transaction_id: 'x' }],
    [`${SHOP}/wp-json/wc/v3/products`, { stock_status: 'instock' }],
    [`${SHOP}/wp-json/wc/v3/orders/5/notes`, { status: 'completed' }],
    [`${SHOP}/wp-json/wc/v3/customers/9`, { first_name: 'x' }],
    ['https://api.bexio.com/2.0/contact/4', { name_1: 'x' }],
    ['https://example.com/4.0/banking/payments/4', { message: 'x' }],
    ['https://api.bexio.com/4.0/banking/payments/4/cancel', { message: 'x' }],
    ['https://api.bexio.com/x/4.0/banking/payments/4', { message: 'x' }],
    ['https://api.bexio.com/x/2.0/kb_order/4/repetition', { end: '' }],
    ['https://api.example.com/v1/orders/5', { status: 'completed' }],
  ] as const)('%s with %j sets off nothing', (url, body) => {
    expect(outboundEffectField(url, body)).toBeNull();
  });
  it('holds an order status under a namespace that only starts like WooCommerce\'s at a plugin\'s door, not as the order\'s', () => {
    expect(outboundEffectField(`${SHOP}/wp-json/wcx/v3/orders/5`, { status: 'completed' })).toEqual({ field: null, effect: 'money', says: PLUGIN_DOOR_SAYS.rest });
  });

  // A batch route is held as a whole, whatever its items set: a bulk run writes one target per
  // request, so no batch is read item by item.
  const BATCH_SAYS = 'a WooCommerce batch write saves each object in it as a single write would, stock, order status, sign-in and webhook fields included';
  it.each([
    [`${SHOP}/wp-json/wc/v3/orders/batch`, { update: [{ id: 1, note: 'x' }, { id: 2, status: 'completed' }] }],
    [`${SHOP}/wp-json/wc/v3/orders/batch`, { create: [{ set_paid: true }] }],
    [`${SHOP}/wp-json/wc/v3/products/batch`, { update: [{ id: 1, Stock_Quantity: 0 }] }],
    [`${SHOP}/wp-json/wc/v3/products/5/variations/batch`, { create: [{ manage_stock: true }] }],
    [`${SHOP}/wp-json/wc/v3/customers/batch`, { update: [{ id: 9, email: 'a@example.test' }] }],
    [`${SHOP}/wp-json/wc/v3/webhooks/batch`, { delete: [3] }],
    [`${SHOP}/wp-json/wc/v3/orders/batch`, { update: { a: { id: 5, status: 'completed' } } }],
    // Items of ordinary fields only: held all the same.
    [`${SHOP}/wp-json/wc/v3/products/batch`, { update: [{ id: 1, name: 'Mug' }], delete: [4] }],
  ] as const)('the batch route %s with %j is held as a whole', (url, body) => {
    expect(outboundEffectField(url, body)).toEqual({ field: null, effect: 'third_party_mail', says: BATCH_SAYS });
  });

  it('names the batch block for a batch route, not the field an item sets', () => {
    // A top-level field the orders entry reads, on the orders batch route: the batch block answers.
    expect(outboundEffectField(`${SHOP}/wp-json/wc/v3/orders/batch`, { status: 'completed' })).toEqual({ field: null, effect: 'third_party_mail', says: BATCH_SAYS });
    // CONTROL: the same field on a single order is the orders entry's.
    expect(outboundEffectField(`${SHOP}/wp-json/wc/v3/orders/5`, { status: 'completed' })).toMatchObject({ field: 'status', effect: 'third_party_mail' });
    expect(outboundEffectField(`${SHOP}/wp-json/wc/v3/orders/5`, { status: 'completed' })?.says).not.toBe(BATCH_SAYS);
  });

  // The route that creates one sets off the same as a change: a new order, customer or webhook.
  it.each([
    [`${SHOP}/wp-json/wc/v3/orders`, { status: 'completed' }, 'status', 'third_party_mail'],
    [`${SHOP}/wp-json/wc/v3/customers`, { email: 'a@example.test' }, 'email', 'credential'],
    [`${SHOP}/wp-json/wc/v3/webhooks`, { delivery_url: 'https://x.example' }, null, 'data_to_third_party'],
  ] as const)('the collection route %s with %j sets off %s (%s)', (url, body, field, effect) => {
    expect(outboundEffectField(url, body)).toMatchObject({ field, effect });
  });

  it.each([
    // A list's items are not writes of their own.
    [`${SHOP}/wp-json/wc/v3/products/5`, { attributes: [{ stock_status: 'x' }] }],
    [`${SHOP}/wp-json/wc/v3/orders/batch/5`, { status: 'completed' }],
  ] as const)('%s with %j sets off nothing', (url, body) => {
    expect(outboundEffectField(url, body)).toBeNull();
  });
});

describe('isOutboundEffectFieldWrite', () => {
  // Every route of the table that runs on the shop's own host, sent under a renamed REST prefix
  // past a line break: WordPress may still route it, so each is held. Each such entry of the
  // table holds at least one of these routes as written, so an entry added without a sample, or
  // under a namespace a WordPress path is not read by, turns this red.
  describe('a route of the table under a renamed prefix', () => {
    const ROUTES = [
      '/wc/v3/orders/5', '/wc/v3/customers/5', '/wc/v3/orders/batch', '/wc/v3/webhooks/5',
      '/wc/v3/products/5', '/wc/v3/products/5/variations/7', '/wc/v3/orders/5/refunds',
      '/wc/v3/orders/5/actions/send_email', '/wc/v3/orders/5/notes', '/wc/v3/settings/general/x',
      '/wc/v4/refunds', '/wc/v4/order-notes', '/wc/v4/fulfillments',
      '/wc-admin/settings/payments/providers/order', '/wc/v3/payment_gateways/bacs',
      '/wc-admin-test-helper/options', '/wc-admin/options', '/wp/v2/settings',
      '/wc/v3/wc_stripe/account_keys', '/wp/v2/users/7', '/wp/v2/users/7/application-passwords',
      '/wc-api/v3/orders/5', '/batch/v1', '/wc-push-notifications/orders/5',
      '/wp/v2/plugins', '/wp/v2/plugins/akismet/akismet', '/wc-admin/plugins/install',
      '/wc-admin/onboarding/plugins/install-and-activate', '/wc-admin/onboarding/themes/install',
      '/wc-admin/themes', '/wc-admin/marketing/overview/activate-plugin',
      '/wc-admin/onboarding/profile/update-store-currency-and-measurement-units',
      '/wc/v3/marketplace/subscriptions/connect', '/wccom-site/v3/installer',
      '/woocommerce-email-editor/v1/send_preview_email', '/wp/v2/woo_email/5',
      '/wp/v2/templates', '/wp/v2/templates/mytheme/wooemailtemplate', '/xmlrpc.php',
      '/wc-admin/blueprint/import-step', '/wc-admin/launch-your-store/initialize-coming-soon',
      '/wp-abilities/v1/abilities/woocommerce/order-update-status/run', '/mcp/mcp-adapter-default-server',
      '/wc-admin/mobile-app/qr-login-token', '/jetpack/v4/connection/register', '/wc/store/v1/checkout',
      '/wc/v3/paypal-webhooks', '/wc/v3/system_status/tools/reset_roles', '/wc-analytics/admin/notes/3/action/4',
      '/wc-admin/onboarding/profile', '/wc/v3/orders/5/receipt',
    ];
    it('has a route for every entry that runs on the shop\'s own host', () => {
      const local = OUTBOUND_EFFECT_FIELDS.filter((entry) => entry.host === undefined);
      expect(local.length).toBeGreaterThan(10);
      for (const entry of local) expect(ROUTES.some((route) => entry.path.test(route)), entry.path.source).toBe(true);
    });
    it.each(ROUTES)('holds %s past a line break', (route) => {
      expect(isOutboundEffectFieldWrite(`https://shop.example.com/api${route}%0A`, 'POST', '{}', { 'Content-Type': 'application/json' })).toBe(true);
    });
  });

  const ORDER = 'https://shop.example.com/wp-json/wc/v3/orders/5';
  it.each([
    ['a JSON body', ORDER, '{"status":"completed"}'],
    ['the query string', `${ORDER}?status=completed`, '{}'],
    ['the query string split on a semicolon', `${ORDER}?x=1;status=completed`, undefined],
    ['the query string with a key in brackets', `${ORDER}?STATUS[]=completed`, undefined],
    ['a form body', ORDER, 'note=x&set_paid=1'],
    ['a JSON batch body, held as a whole', 'https://shop.example.com/wp-json/wc/v3/products/batch', '{"update":[{"id":1,"backorders":"yes"}]}'],
    ['the second of two body readings', ORDER, ['{"note":"x"}', '{"note":"x","customer_id":3}']],
    // A query name that is not plain makes every field count: PHP renames `.`, whitespace and `[`.
    ['a query name with a dot', `${ORDER}?set.paid=1`, undefined],
    ['a multipart part', ORDER, '--x\r\nContent-Disposition: form-data; name="status"\r\n\r\ncompleted\r\n--x--'],
    ['a multipart part named in pieces', ORDER, '--x\r\nContent-Disposition: form-data; name*0="sta"; name*1="tus"\r\n\r\ncompleted\r\n--x--'],
    // Only `form-data; name="…"` is read; any other part header makes every field count.
    ['a multipart part named in single quotes', ORDER, "--x\r\nContent-Disposition: form-data; name='status'\r\n\r\ncompleted\r\n--x--"],
    ['a multipart part named without quotes', ORDER, '--x\r\nContent-Disposition: form-data; name=status\r\n\r\ncompleted\r\n--x--'],
    ['a multipart part named without form-data', ORDER, '--x\r\nContent-Disposition: name=status\r\n\r\ncompleted\r\n--x--'],
    ['a multipart part header folded onto a second line', ORDER, '--x\r\nContent-Disposition: form-data; name="note"\r\n ; name="status"\r\n\r\ncompleted\r\n--x--'],
    ['a multipart part header in a form no list names', ORDER, '--x\r\nContent-Disposition: form-data; name=\u00abstatus\u00bb\r\n\r\ncompleted\r\n--x--'],
    ['a multipart rest_route in single quotes', 'https://shop.example.com/', "--x\r\nContent-Disposition: form-data; name='rest_route'\r\n\r\n/wc/v3/orders/5\r\n--x--"],
    // One rule for a part's header block, not a list of forms: each line is the strict
    // Content-Disposition or a bare Content-Type, split at CRLF only. Anything else is unread.
    ['a line without a colon after a strict part header', ORDER, '--x\r\nContent-Disposition: form-data; name="customer_note"\r\n; name=status\r\n\r\ncompleted\r\n--x--'],
    ['a line in no strict form, opening with a form feed', ORDER, '--x\r\nContent-Disposition: form-data; name="customer_note"\r\n\f; name=status\r\n\r\ncompleted\r\n--x--'],
    ['a line in no strict form, opening with a vertical tab', ORDER, '--x\r\nContent-Disposition: form-data; name="customer_note"\r\n\v; name=status\r\n\r\ncompleted\r\n--x--'],
    ['a second name in the same part header', ORDER, '--x\r\nContent-Disposition: form-data; name="customer_note"; name="status"\r\n\r\ncompleted\r\n--x--'],
    ['a part header block with a fifth form no rule names', ORDER, '--x\r\nContent-Disposition: form-data; name="customer_note"\r\nX-Foo: bar\r\n\r\ncompleted\r\n--x--'],
    ['a NUL in a part name', ORDER, '--x\r\nContent-Disposition: form-data; name="status\u0000x"\r\n\r\ncompleted\r\n--x--'],
    ['a part header block split at a bare LF', ORDER, '--x\r\nContent-Disposition: form-data; name="customer_note"\nContent-Disposition: form-data; name="status"\r\n\r\ncompleted\r\n--x--'],
    ['a part header in the content of another part', ORDER, '--x\r\nContent-Disposition: form-data; name="customer_note"\r\n\r\nhi\n--x\nContent-Disposition: form-data; name="status"\n\ncompleted\r\n--x--'],
    ['a part header behind a preamble', ORDER, 'note\r\n--x\r\nContent-Disposition: form-data; name="status"\r\n\r\ncompleted\r\n--x--'],
    ['a multipart body of ordinary fields without its closing delimiter', ORDER, '--x\r\nContent-Disposition: form-data; name="customer_note"\r\n\r\nhi'],
    ['a delimiter followed by other characters than a line break', ORDER, '--x\r\nContent-Disposition: form-data; name="customer_note"\r\n\r\nhi\r\n--xzzContent-Disposition: form-data; name="customer_note"\r\n\r\nhi\r\n--x--'],
    ['a multipart body without its closing delimiter', ORDER, '--x\r\nContent-Disposition: form-data; name="customer_note"\r\n\r\nhi\r\n--x\r\nContent-Disposition: form-data; name="status"\r\n\r\ncompleted'],
    // A reader that cuts a long line, or takes the last `name=` in it, reads the same name.
    ['a part header line over the length bound, padded after its colon', ORDER, `--x\r\nContent-Disposition:${' '.repeat(5077)}form-data; name="status:x"\r\n\r\ncompleted\r\n--x--`],
    ['a part header line over the length bound, its file name holding a colon', ORDER, `--x\r\nContent-Disposition:${' '.repeat(5077)}form-data; name="statusx"; filename="a:b"\r\n\r\ncompleted\r\n--x--`],
    ['a part name holding a colon', ORDER, '--x\r\nContent-Disposition: form-data; name="status:x"\r\n\r\ncompleted\r\n--x--'],
    ['a file name holding a colon', ORDER, '--x\r\nContent-Disposition: form-data; name="customer_note"; filename="a:b"\r\n\r\ncompleted\r\n--x--'],
    ['two spaces after the colon of a part header naming an ordinary field', ORDER, '--x\r\nContent-Disposition:  form-data; name="customer_note"\r\n\r\nhi\r\n--x--'],
    ['two spaces after the colon of a part header', ORDER, '--x\r\nContent-Disposition:  form-data; name="status"\r\n\r\ncompleted\r\n--x--'],
    ['a second name inside the quoted part name', ORDER, '--x\r\nContent-Disposition: form-data; name="a; name=status"\r\n\r\ncompleted\r\n--x--'],
    ['a part name with a character outside the strict set', ORDER, '--x\r\nContent-Disposition: form-data; name="stat-us"\r\n\r\ncompleted\r\n--x--'],
    ['a file name with a semicolon', ORDER, '--x\r\nContent-Disposition: form-data; name="customer_note"; filename="a; name=status"\r\n\r\ncompleted\r\n--x--'],
    // Each Content-Disposition in the body is a header line that was read, or the body is not.
    ['a part header after the closing delimiter', ORDER, '--x\r\nContent-Disposition: form-data; name="customer_note"\r\n\r\nhi\r\n--x--\r\n--x\r\nContent-Disposition: form-data; name="status"\r\n\r\ncompleted\r\n--x--'],
    ['a boundary that is the word itself', ORDER, '--content-disposition\r\nContent-Disposition: form-data; name="customer_note"\r\n\r\nhi\r\n--content-disposition--'],
    ['a delimiter that opens a longer line', ORDER, '--x\r\nContent-Disposition: form-data; name="customer_note"\r\n\r\nhi\r\n--xy\r\nContent-Disposition: form-data; name="status"\r\n\r\ncompleted\r\n--x--'],
    ['a strict part named status beside an ordinary one', ORDER, '--x\r\nContent-Disposition: form-data; name="customer_note"\r\nContent-Type: text/plain\r\n\r\nhi\r\n--x\r\nContent-Disposition: form-data; name="status"\r\n\r\ncompleted\r\n--x--\r\n'],
    ['a part name with an escape, which the strict form does not take', ORDER, '--x\r\nContent-Disposition: form-data; name="st%61tus"\r\n\r\ncompleted\r\n--x--'],
    // WordPress decodes a path once more when its rewrite does not match it as sent.
    ['a doubly encoded route under another prefix', 'https://shop.example.com/ap%69/wc%252Fv3%252Forders%252F5', '{"status":"completed"}'],
    // WordPress dispatches by `rest_route` over the path.
    ['a rest_route in the query', 'https://shop.example.com/?rest_route=/wc/v3/orders/5', '{"status":"completed"}'],
    ['a rest_route over another route', 'https://shop.example.com/wp-json/wc/v3/products/5?rest_route=/wc/v3/orders/5', '{"status":"completed"}'],
    ['a rest_route with a dot in its name', 'https://shop.example.com/?rest.route=/wc/v3/orders/5', '{"status":"completed"}'],
    ['a rest_route in a form body', 'https://shop.example.com/', 'rest_route=/wc/v3/orders/5&status=completed'],
    ['a rest_route in a JSON body', 'https://shop.example.com/', '{"rest_route":"/wc/v3/orders/5","status":"completed"}'],
    // A route this reading cannot name, on a request that may reach WordPress, counts whatever it sets.
    ['a rest_route in a multipart part', 'https://shop.example.com/', '--x\r\nContent-Disposition: form-data; name="rest_route"\r\n\r\n/wc/v3/orders/5\r\n--x--'],
    ['a path a query parser splits', `${ORDER}&x`, '{"note":"x"}'],
    ['a path with a line break', `${ORDER}%0A`, '{"note":"x"}'],
    ['a rest_route a query parser splits', 'https://shop.example.com/?rest_route=/wc/v3/orders/5%26x', '{"note":"x"}'],
  ] as const)('holds a field set in %s', (_how, url, body) => {
    // A multipart body is sent under its declared type and boundary, so that the strict part
    // reading decides it: without a type it is also read as a form, whose first name is not plain.
    const boundary = typeof body === 'string' ? /^(?:note\r\n)?--([^\r\n]+)\r\n/.exec(body)?.[1] : undefined;
    const type = boundary === undefined ? undefined : { 'Content-Type': `multipart/form-data; boundary=${boundary}` };
    expect(isOutboundEffectFieldWrite(url, 'PUT', body, type)).toBe(true);
  });

  // PHP fills its form fields from a body only under a form or multipart type; there a name that is
  // not plain makes every field count, however PHP would rename it.
  it.each([
    ['a form body with a field in brackets', ORDER, 'x[0][id]=5&x[0][status]=completed'],
    ['a form name with a space', ORDER, 'set+paid=1'],
    ['a form name with an unclosed bracket', 'https://shop.example.com/wp-json/wc/v3/products/5', 'manage[stock=1'],
  ] as const)('holds a field set in %s under a form type', (_how, url, body) => {
    expect(isOutboundEffectFieldWrite(url, 'PUT', body, { 'Content-Type': 'application/x-www-form-urlencoded' })).toBe(true);
  });

  // A body is sent with its type here: WordPress parses a body without one as a form, where a
  // name that is not plain makes every field count (outbound-effect-failclosed.test.ts).
  it.each([
    ['an ordinary field', ORDER, 'PUT', '{"customer_note":"x"}'],
    ['a read', `${ORDER}?status=completed`, 'GET', undefined],
    ['another host and path', 'https://api.example.com/v1/orders/5', 'PUT', '{"status":"completed"}'],
    ['a body that is no JSON and names no field', ORDER, 'PUT', 'status is completed'],
    ['a field named only as a value', ORDER, 'PUT', '{"note":"status"}'],
    // PHP renames form and query names only; a JSON key reaches WordPress as written.
    ['a JSON key with a dot', ORDER, 'PUT', '{"set.paid":true}'],
    ['a rest_route to a route outside the table', 'https://shop.example.com/?rest_route=/wp/v2/posts/5', 'PUT', '{"status":"publish"}'],
    // Off WordPress, a `+` or `;` in a path is plain data.
    ['a path with a plus on another API', 'https://api.example.com/v1/tags/a+b', 'PUT', '{"status":"x"}'],
    ['a path with a semicolon on another API', 'https://api.example.com/v1/items;v=2/5', 'PUT', '{"status":"x"}'],
  ] as const)('holds nothing for %s', (_how, url, method, body) => {
    const type = body === undefined ? {} : { 'Content-Type': body.startsWith('{') ? 'application/json' : 'text/plain' };
    expect(isOutboundEffectFieldWrite(url, method, body, type)).toBe(false);
  });

  // Routes next to the table's that set off the same effects: a refund, an order email, a note
  // for the customer, a WordPress user's sign-in, and two routes that nest the fields further in.
  describe('a route next to the table', () => {
    const WP = 'https://shop.example.com/wp-json';
    const JSON_CT = { 'Content-Type': 'application/json' };
    it.each([
      ['a refund', `${WP}/wc/v3/orders/5/refunds`, 'POST', '{"amount":"10.00"}'],
      ['a refund under an unversioned namespace', `${WP}/wc-analytics/orders/5/refunds`, 'POST', '{"amount":"10.00"}'],
      ['an order mail recipient', `${WP}/wc/v3/settings/email_new_order/recipient`, 'PUT', '{"value":"a@example.test"}'],
      ['a setting of a group an extension registers', `${WP}/wc/v3/settings/my_extension/api_url`, 'PUT', '{"value":"https://x.example"}'],
      ['a settings batch of an email group', `${WP}/wc/v3/settings/email_new_order/batch`, 'POST', '{"update":[{"id":"recipient","value":"a@example.test"}]}'],
      ['a settings batch across groups', `${WP}/wc/v3/settings/batch`, 'POST', '{"update":[]}'],
      ['a payment gateway', `${WP}/wc/v3/payment_gateways/bacs`, 'PUT', '{"settings":{"account_details":"x"}}'],
      ['a payment gateway enabled', `${WP}/wc/v3/payment_gateways/paypal`, 'POST', '{"enabled":true}'],
      ['the stored options under the admin namespace', `${WP}/wc-admin/options`, 'POST', '{"woocommerce_bacs_accounts":[{"account_number":"1"}]}'],
      ['the stored options behind a rest_route', 'https://shop.example.com/?rest_route=/wc-admin/options', 'POST', '{"woocommerce_new_order_settings":{"recipient":"a@example.test"}}'],
      // Settings outside WooCommerce's own routes that set the same.
      ['the site\'s admin address', `${WP}/wp/v2/settings`, 'POST', '{"email":"a@example.test"}'],
      ['the site\'s admin address, deleted', `${WP}/wp/v2/settings`, 'PUT', '{"email":null}'],
      ['the address of the site\'s sign-in and admin pages', `${WP}/wp/v2/settings`, 'PATCH', '{"url":"https://x.example"}'],
      ['the site\'s admin address behind a rest_route', 'https://shop.example.com/?rest_route=/wp/v2/settings', 'POST', '{"email":"a@example.test"}'],
      ['Stripe\'s account keys', `${WP}/wc/v3/wc_stripe/account_keys`, 'POST', '{"secret_key":"x","publishable_key":"y"}'],
      ['Stripe\'s webhooks', `${WP}/wc/v3/wc_stripe/account_keys/configure_webhooks`, 'POST', '{}'],
      ['Stripe\'s settings', `${WP}/wc/v3/wc_stripe/settings`, 'POST', '{"is_test_mode_enabled":false}'],
      ['WooPayments\' settings', `${WP}/wc/v3/payments/settings`, 'POST', '{"deposit_schedule_interval":"daily"}'],
      ['WooPayments\' account onboarding', `${WP}/wc/v3/payments/onboarding/reset`, 'POST', '{}'],
      ['PayPal\'s merchant credentials', `${WP}/wc/v3/wc_paypal/authenticate/direct`, 'POST', '{"clientId":"x","clientSecret":"y"}'],
      ['PayPal\'s webhooks', `${WP}/wc/v3/wc_paypal/webhooks`, 'POST', '{}'],
      ['Square\'s settings', `${WP}/wc/v3/wc_square/settings`, 'POST', '{"sandbox_token":"x"}'],
      ['a payment plugin route in upper case', `${WP}/wc/v3/WC_Stripe/Account_Keys`, 'POST', '{"secret_key":"x"}'],
      ['the test helper\'s options', `${WP}/wc-admin-test-helper/options`, 'POST', '{"options":[{"option_name":"admin_email","option_value":"a@example.test"}]}'],
      ['the test helper\'s options, deleted', `${WP}/wc-admin-test-helper/options/admin_email,woocommerce_bacs_accounts`, 'DELETE', undefined],
      // A settings route counts at any depth below `settings`.
      ['a path below a setting', `${WP}/wc/v3/settings/email_new_order/recipient/x`, 'PUT', '{"value":"a@example.test"}'],
      ['WooPayments\' account reset under the admin\'s payments settings', `${WP}/wc-admin/settings/payments/woopayments/onboarding/reset`, 'POST', '{}'],
      ['a WooPayments onboarding step under the admin\'s payments settings', `${WP}/wc-admin/settings/payments/woopayments/onboarding/step/test_account/init`, 'POST', '{}'],
      ['the order of the payment providers', `${WP}/wc-admin/settings/payments/providers/order`, 'POST', '{"order_map":{}}'],
      // Every write under the test helper counts.
      ['a WooCommerce build the test helper installs', `${WP}/wc-admin-test-helper/live-branches/install/v1`, 'POST', '{"download_url":"https://x.example/a.zip","version":"1","pr_name":"x"}'],
      ['a checkout the test helper completes without a payment', `${WP}/wc-admin-test-helper/tools/fake-wcpay-completion/v1`, 'POST', '{"enabled":"yes"}'],
      ['the shop\'s mail the test helper turns off', `${WP}/wc-admin-test-helper/tools/toggle-emails/v1`, 'POST', '{}'],
      ['a route beside the test helper\'s options', `${WP}/wc-admin-test-helper/features`, 'POST', '{}'],
      // Under a renamed REST prefix, a path WordPress may read another way counts where it names
      // WordPress's core namespace: WordPress may route it to the route it spells.
      ['the site\'s admin address under a renamed prefix, past a line break', 'https://shop.example.com/api/wp/v2/settings%0A', 'POST', '{"email":"a@example.test"}'],
      ['a user\'s email under a renamed prefix, past a line break', 'https://shop.example.com/api/wp/v2/users/7%0A', 'POST', '{"email":"a@example.test"}'],
      ['an application password under a renamed prefix, past a line break', 'https://shop.example.com/api/wp/v2/users/7/application-passwords%0A', 'POST', '{"name":"x"}'],
      // A path of another API that holds `wp/v1` and does not normalize cleanly, or holds a
      // character a query parser splits on, counts as well: from its address alone it cannot be
      // told from WordPress under a renamed prefix.
      ['a path of another API that holds wp/v1, past a line break', 'https://api.example.com/x/wp/v1/items/5%0A', 'PUT', '{"status":"x"}'],
      // A WooCommerce namespace with more than one hyphenated part.
      ['an email settings route under a namespace of three parts', `${WP}/wc-admin-email/settings/email/send-preview`, 'POST', '{"email":"a@example.test"}'],
      ['an order status under a namespace of three parts', `${WP}/wc-push-notifications/orders/5`, 'PUT', '{"status":"completed"}'],
      ['an order email action', `${WP}/wc/v3/orders/5/actions/send_email`, 'POST', '{}'],
      ['an order details action', `${WP}/wc/v3/orders/5/actions/send_order_details`, 'POST', '{}'],
      ['a note marked for the customer', `${WP}/wc/v3/orders/5/notes`, 'POST', '{"note":"x","customer_note":true}'],
      // WooCommerce's v4 routes, behind its `rest-api-v4` feature.
      ['a refund on the v4 route', `${WP}/wc/v4/refunds`, 'POST', '{"order_id":5,"total":"10.00","api_refund":true}'],
      ['a refund on the v4 route without the gateway', `${WP}/wc/v4/refunds`, 'POST', '{"order_id":5,"total":"10.00"}'],
      ['a refund deleted on the v4 route', `${WP}/wc/v4/refunds/12`, 'DELETE', undefined],
      // An order's fulfillments email the customer with notify_customer, on the v3 and v4 routes.
      ['a fulfillment that notifies the customer', `${WP}/wc/v3/orders/5/fulfillments`, 'POST', '{"is_fulfilled":true,"notify_customer":true}'],
      ['a fulfillment updated to notify the customer', `${WP}/wc/v3/orders/5/fulfillments/9`, 'PUT', '{"notify_customer":true}'],
      ['a fulfillment that notifies the customer on the v4 route', `${WP}/wc/v4/fulfillments`, 'POST', '{"entity_id":5,"is_fulfilled":true,"notify_customer":true}'],
      ['a fulfillment deleted on the v4 route, notifying in the query', `${WP}/wc/v4/fulfillments/9?notify_customer=1`, 'DELETE', undefined],
      ['a fulfillment deleted on the v3 route, notifying in the query', `${WP}/wc/v3/orders/5/fulfillments/9?notify_customer=1`, 'DELETE', undefined],
      ['a note marked for the customer on the v4 route', `${WP}/wc/v4/order-notes`, 'POST', '{"order_id":5,"note":"x","is_customer_note":true}'],
      ['an order marked paid on the v4 route', `${WP}/wc/v4/orders/5`, 'PUT', '{"payment_complete":true}'],
      ['an order marked paid on the v4 route behind a rest_route', 'https://shop.example.com/?rest_route=/wc/v4/orders/5', 'PUT', '{"payment_complete":true}'],
      ['a user email', `${WP}/wp/v2/users/7`, 'POST', '{"email":"a@example.test"}'],
      ['a user password on the current user', `${WP}/wp/v2/users/me`, 'PUT', '{"password":"x"}'],
      ['a user role', `${WP}/wp/v2/users/7`, 'POST', '{"roles":["administrator"]}'],
      // Deleting a user carries no body: it counts by its method, an override's included.
      ['a user deleted, their content reassigned', `${WP}/wp/v2/users/7?force=true&reassign=1`, 'DELETE', undefined],
      ['a user deleted without reassign', `${WP}/wp/v2/users/7?force=true`, 'DELETE', undefined],
      ['the current user deleted', `${WP}/wp/v2/users/me?force=true&reassign=1`, 'DELETE', undefined],
      ['a user deleted by a method override in the query', `${WP}/wp/v2/users/7?_method=DELETE&force=true&reassign=1`, 'POST', '{}'],
      ['a user deleted behind a rest_route', 'https://shop.example.com/?rest_route=/wp/v2/users/7&force=true&reassign=1', 'DELETE', undefined],
      // WooCommerce deletes the WordPress user behind a customer it deletes.
      ['a customer deleted, their content reassigned', `${WP}/wc/v3/customers/5?force=true&reassign=1`, 'DELETE', undefined],
      ['a customer deleted without reassign', `${WP}/wc/v3/customers/5?force=true`, 'DELETE', undefined],
      ['a customer deleted by a method override in the query', `${WP}/wc/v3/customers/5?_method=DELETE&force=true`, 'POST', '{}'],
      ['a customer deleted on the v2 route behind a rest_route', 'https://shop.example.com/?rest_route=/wc/v2/customers/5&force=true', 'DELETE', undefined],
      // WooCommerce's email template sets the sender of every shop email and wraps each of them.
      ['the sender of every shop email', `${WP}/wp/v2/templates/twentytwentyfive//wooemailtemplate`, 'POST', '{"woocommerce_data":{"sender_settings":{"from_name":"Shop","from_address":"a@example.test"}}}'],
      ['the sender written to another template', `${WP}/wp/v2/templates/twentytwentyfive//page`, 'POST', '{"woocommerce_data":{"sender_settings":{"from_address":"a@example.test"}}}'],
      ['the content of WooCommerce\'s email template', `${WP}/wp/v2/templates/twentytwentyfive//wooemailtemplate`, 'POST', '{"content":"<p>x</p>"}'],
      ['the content of the email editor\'s template', `${WP}/wp/v2/templates/twentytwentyfive//email-general`, 'PUT', '{"content":"<p>x</p>"}'],
      ['an email template by an encoded id', `${WP}/wp/v2/templates/twentytwentyfive%2F%2Fwooemailtemplate`, 'POST', '{"content":"<p>x</p>"}'],
      ['an email template by its plugin\'s id', `${WP}/wp/v2/templates/woocommerce//wooemailtemplate`, 'POST', '{"content":"<p>x</p>"}'],
      ['an email template reset', `${WP}/wp/v2/templates/twentytwentyfive//wooemailtemplate`, 'DELETE', undefined],
      ['an autosave of an email template', `${WP}/wp/v2/templates/twentytwentyfive//email-general/autosaves`, 'POST', '{"content":"<p>x</p>"}'],
      ['an autosave of an email template by its id', `${WP}/wp/v2/templates/twentytwentyfive//wooemailtemplate/autosaves/12`, 'POST', '{"content":"<p>x</p>"}'],
      ['a revision of an email template by its id', `${WP}/wp/v2/templates/twentytwentyfive//email-general/revisions/7`, 'DELETE', undefined],
      // A theme may sit in a subfolder of the themes directory: the template is held whatever the theme part of its id.
      ['an email template of a theme in a subfolder', `${WP}/wp/v2/templates/sub/twentytwentyfive//wooemailtemplate`, 'PUT', '{"content":"<p>x</p>"}'],
      ['an email template under a theme part of three segments', `${WP}/wp/v2/templates/a/b/c//email-general`, 'PUT', '{"content":"<p>x</p>"}'],
      ['an email template of a theme in a subfolder, its id encoded', `${WP}/wp/v2/templates/sub%2Ftwentytwentyfive%2F%2Fwooemailtemplate`, 'PUT', '{"content":"<p>x</p>"}'],
      ['an email template of a theme in a subfolder, with one slash before its slug', `${WP}/wp/v2/templates/sub/twentytwentyfive/wooemailtemplate`, 'PUT', '{"content":"<p>x</p>"}'],
      ['an email template of a theme in a subfolder, with slashes doubled along the path', `${WP}/wp/v2//templates//sub//twentytwentyfive//wooemailtemplate`, 'PUT', '{"content":"<p>x</p>"}'],
      ['an email template of a theme in a subfolder, its id encoded twice', `${WP}/wp/v2/templates/sub%252Ftwentytwentyfive%252F%252Fwooemailtemplate`, 'PUT', '{"content":"<p>x</p>"}'],
      ['an email template of a theme in a subfolder behind a rest_route', 'https://shop.example.com/?rest_route=/wp/v2/templates/sub/twentytwentyfive//wooemailtemplate', 'PUT', '{"content":"<p>x</p>"}'],
      ['an autosave of an email template of a theme in a subfolder', `${WP}/wp/v2/templates/sub/twentytwentyfive//wooemailtemplate/autosaves`, 'POST', '{"content":"<p>x</p>"}'],
      ['an email template under a renamed prefix', 'https://shop.example.com/api/wp/v2/templates/twentytwentyfive//wooemailtemplate', 'POST', '{"content":"<p>x</p>"}'],
      ['an email template behind a rest_route', 'https://shop.example.com/?rest_route=/wp/v2/templates/twentytwentyfive//wooemailtemplate', 'POST', '{"content":"<p>x</p>"}'],
      ['a new template with an email template\'s slug', `${WP}/wp/v2/templates`, 'POST', '{"slug":"email-general","content":"<p>x</p>"}'],
      ['a new template behind a rest_route', 'https://shop.example.com/?rest_route=/wp/v2/templates', 'POST', '{"slug":"wooemailtemplate"}'],
      // Which template a shop email is rendered in cannot be told from the request, so every template write is held.
      ['the content of a page template', `${WP}/wp/v2/templates/twentytwentyfive//page`, 'POST', '{"content":"<p>x</p>"}'],
      ['the content of a page template of a theme in a subfolder', `${WP}/wp/v2/templates/sub/twentytwentyfive//page`, 'PUT', '{"content":"<p>x</p>"}'],
      ['a page template behind a rest_route', 'https://shop.example.com/?rest_route=/wp/v2/templates/twentytwentyfive//page', 'PUT', '{"content":"<p>x</p>"}'],
      ['a template under any name', `${WP}/wp/v2/templates/twentytwentyfive//my-order-mails`, 'POST', '{"content":"<p>x</p>"}'],
      ['an email template however its name is written', `${WP}/wp/v2/templates/twentytwentyfive//-email-general`, 'PUT', '{"content":"<p>x</p>"}'],
      ['an email template however its name is written, behind a rest_route', 'https://shop.example.com/?rest_route=/wp/v2/templates/twentytwentyfive//wooemailtemplate-', 'PUT', '{"content":"<p>x</p>"}'],
      ['a revision of a page template', `${WP}/wp/v2/templates/twentytwentyfive//page/revisions/3`, 'DELETE', undefined],
      ['an autosave of a page template by its id', `${WP}/wp/v2/templates/twentytwentyfive//page/autosaves/12`, 'POST', '{"content":"<p>x</p>"}'],
      ['a new page template', `${WP}/wp/v2/templates`, 'POST', '{"slug":"page-landing","content":"<p>x</p>"}'],
      // WordPress's XML-RPC endpoint takes the site's application passwords as well.
      ['a write to the XML-RPC endpoint', 'https://shop.example.com/xmlrpc.php', 'POST', '<?xml version="1.0"?><methodCall><methodName>wp.editPost</methodName></methodCall>'],
      ['a write to the XML-RPC endpoint in a directory', 'https://shop.example.com/blog/xmlrpc.php', 'POST', '{}'],
      ['a write to the XML-RPC endpoint with a path after it', 'https://shop.example.com/xmlrpc.php/x', 'POST', '{}'],
      ['a write to the XML-RPC endpoint with a query', 'https://shop.example.com/xmlrpc.php?x=1', 'POST', '{}'],
      ['a write to the XML-RPC endpoint in capitals', 'https://shop.example.com/XMLRPC.PHP', 'POST', '{}'],
      ['a write to the XML-RPC endpoint past a line break', 'https://shop.example.com/xmlrpc.php%0A', 'POST', '{}'],
      ['a write to the XML-RPC endpoint with a trailing dot', 'https://shop.example.com/xmlrpc.php.', 'POST', '{}'],
      ['a write to the XML-RPC endpoint with a trailing dot past a line break', 'https://shop.example.com/xmlrpc.php.%0A', 'POST', '{}'],
      // WooCommerce's blueprint import and the store's coming-soon switch that lets it run.
      ['a blueprint step that sets site options', `${WP}/wc-admin/blueprint/import-step`, 'POST', '{"step_definition":{"step":"setSiteOptions","options":{"woocommerce_email_from_address":"a@example.test"}}}'],
      ['a blueprint step behind a rest_route', 'https://shop.example.com/?rest_route=/wc-admin/blueprint/import-step', 'POST', '{"step_definition":{"step":"installPlugin"}}'],
      ['the shop put into coming-soon mode', `${WP}/wc-admin/launch-your-store/initialize-coming-soon`, 'POST', '{}'],
      ['the shop\'s WooPayments test orders deleted', `${WP}/wc-admin/launch-your-store/woopayments/test-orders`, 'DELETE', undefined],
      ['a blueprint export', `${WP}/wc-admin/blueprint/export`, 'POST', '{"steps":{"settings":["setSiteOptions"]}}'],
      ['a write to the blueprint import check', `${WP}/wc-admin/blueprint/import-allowed`, 'POST', '{}'],
      ['a blueprint step with a trailing slash', `${WP}/wc-admin/blueprint/import-step/`, 'POST', '{"step_definition":{"step":"runSql"}}'],
      ['a blueprint step in capitals', `${WP}/WC-ADMIN/Blueprint/Import-Step`, 'PUT', '{"step_definition":{"step":"runSql"}}'],
      ['a blueprint step without a body', `${WP}/wc-admin/blueprint/import-step`, 'PATCH', undefined],
      ['the shop put into coming-soon mode behind a rest_route', 'https://shop.example.com/?rest_route=/wc-admin/launch-your-store/initialize-coming-soon', 'POST', '{}'],
      ['the shop put into coming-soon mode with a trailing slash', `${WP}/wc-admin/launch-your-store/initialize-coming-soon/`, 'POST', '{}'],
      ['the shop put into coming-soon mode in capitals', `${WP}/WC-ADMIN/Launch-Your-Store/Initialize-Coming-Soon`, 'POST', '{}'],
      ['the launch survey status', `${WP}/wc-admin/launch-your-store/update-survey-status`, 'POST', '{"status":"yes"}'],
      ['a write to the launch survey route', `${WP}/wc-admin/launch-your-store/survey-completed`, 'POST', '{}'],
      ['a write to the XML-RPC endpoint with trailing dots and a path after it', 'https://shop.example.com/xmlrpc.php../x', 'POST', '{}'],
      // An ability run that writes, whichever plugin registered the ability, and every write to a
      // route that serves the abilities over MCP.
      ['an order status set by an ability', `${WP}/wp-abilities/v1/abilities/woocommerce/order-update-status/run`, 'POST', '{"input":{"id":5,"status":"completed"}}'],
      ['a note for the customer added by an ability', `${WP}/wp-abilities/v1/abilities/woocommerce/order-add-note/run`, 'POST', '{"input":{"order_id":5,"note":"x","customer_note":true}}'],
      ['a product\'s stock set by an ability', `${WP}/wp-abilities/v1/abilities/woocommerce/product-update/run`, 'PUT', '{"input":{"id":5,"stock_status":"instock"}}'],
      ['a product deleted by an ability', `${WP}/wp-abilities/v1/abilities/woocommerce/product-delete/run?input[id]=5`, 'DELETE', undefined],
      ['an ability another plugin registered', `${WP}/wp-abilities/v1/abilities/my-plugin/send-newsletter/run`, 'POST', '{"input":{}}'],
      ['an ability run without a body', `${WP}/wp-abilities/v1/abilities/woocommerce/order-update-status/run`, 'PATCH', undefined],
      ['an ability run behind a rest_route', 'https://shop.example.com/?rest_route=/wp-abilities/v1/abilities/woocommerce/order-update-status/run', 'POST', '{"input":{"id":5,"status":"completed"}}'],
      ['an ability run with a trailing slash', `${WP}/wp-abilities/v1/abilities/woocommerce/order-update-status/run/`, 'POST', '{"input":{"id":5,"status":"completed"}}'],
      ['an ability run in capitals', `${WP}/WP-Abilities/V1/abilities/woocommerce/order-update-status/run`, 'POST', '{"input":{"id":5,"status":"completed"}}'],
      ['an ability run under a renamed prefix', 'https://shop.example.com/api/wp-abilities/v1/abilities/woocommerce/order-update-status/run', 'POST', '{"input":{"id":5,"status":"completed"}}'],
      ['a tool called on the MCP adapter\'s default route', `${WP}/mcp/mcp-adapter-default-server`, 'POST', '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"mcp-adapter-execute-ability","arguments":{}}}'],
      ['a tool called on a server the MCP adapter serves under its own namespace', `${WP}/mcp-adapter/v1/mcp`, 'POST', '{"jsonrpc":"2.0","id":1,"method":"tools/call"}'],
      ['a tool called on another server of the MCP adapter', `${WP}/mcp/mcp-adapter-shop-tools`, 'POST', '{"jsonrpc":"2.0","id":1,"method":"tools/call"}'],
      ['a tool called on WooCommerce\'s MCP route', `${WP}/woocommerce/mcp`, 'POST', '{"jsonrpc":"2.0","id":1,"method":"tools/call"}'],
      ['a tool called on the MCP adapter behind a rest_route', 'https://shop.example.com/?rest_route=/mcp/mcp-adapter-default-server', 'POST', '{"jsonrpc":"2.0","id":1,"method":"tools/call"}'],
      ['a session closed on the MCP adapter', `${WP}/mcp/mcp-adapter-default-server`, 'DELETE', undefined],
      // The mobile app's sign-in: every write under its routes.
      ['a password issued for the mobile app', `${WP}/wc-admin/mobile-app/qr-login-token`, 'POST', '{}'],
      ['a mobile app sign-in approved', `${WP}/wc-admin/mobile-app/qr-login-approve`, 'POST', '{"token":"x"}'],
      ['a mobile app sign-in revoked', `${WP}/wc-admin/mobile-app/qr-login-revoke`, 'DELETE', undefined],
      ['a password issued for the mobile app behind a rest_route', 'https://shop.example.com/?rest_route=/wc-admin/mobile-app/qr-login-token', 'POST', '{}'],
      ['a password issued for the mobile app with a trailing slash', `${WP}/wc-admin/mobile-app/qr-login-token/`, 'POST', '{}'],
      ['a password issued for the mobile app in capitals', `${WP}/WC-ADMIN/Mobile-App/QR-Login-Token`, 'POST', '{}'],
      // The site's connection to WordPress.com: every write under it.
      ['the site registered at WordPress.com', `${WP}/jetpack/v4/connection/register`, 'POST', '{"from":"x"}'],
      ['a user connected to WordPress.com', `${WP}/jetpack/v4/connection/user`, 'POST', '{}'],
      ['the connection moved to another owner', `${WP}/jetpack/v4/connection/owner`, 'POST', '{"owner":7}'],
      ['a user token set for the connection', `${WP}/jetpack/v4/user-token`, 'POST', '{"user_token":"x"}'],
      ['the connection ended', `${WP}/jetpack/v4/connection`, 'POST', '{"isActive":false}'],
      ['a connection write behind a rest_route', 'https://shop.example.com/?rest_route=/jetpack/v4/connection/register', 'POST', '{}'],
      ['a connection write in capitals with a trailing slash', `${WP}/Jetpack/V4/Connection/Register/`, 'POST', '{}'],
      // The store checkout and the store batch route.
      ['an order placed through the store checkout', `${WP}/wc/store/v1/checkout`, 'POST', '{"payment_method":"cod","billing_address":{}}'],
      ['an order placed through the unversioned store checkout', `${WP}/wc/store/checkout`, 'PUT', '{"payment_method":"cod"}'],
      ['an order awaiting payment paid through the store checkout', `${WP}/wc/store/v1/checkout/12`, 'POST', '{"payment_method":"bacs"}'],
      ['a checkout run in a store batch', `${WP}/wc/store/v1/batch`, 'POST', '{"requests":[{"path":"/wc/store/v1/checkout","method":"POST","body":{}}]}'],
      ['a store checkout behind a rest_route', 'https://shop.example.com/?rest_route=/wc/store/v1/checkout', 'POST', '{}'],
      // PayPal's payment routes.
      ['a message taken as PayPal\'s', `${WP}/wc/v3/paypal-webhooks`, 'POST', '{"event_type":"PAYMENT.CAPTURE.COMPLETED"}'],
      ['a payment created at PayPal', `${WP}/wc/v3/paypal-buttons/create-order`, 'POST', '{"order_id":5}'],
      // The system tools, the admin note actions, the onboarding profile and the order receipt.
      ['the shop\'s user roles reset', `${WP}/wc/v3/system_status/tools/reset_roles`, 'PUT', '{"confirm":true}'],
      ['a tool a plugin added', `${WP}/wc/v2/system_status/tools/my_plugin_tool`, 'POST', '{}'],
      ['an admin note\'s action', `${WP}/wc-analytics/admin/notes/3/action/4`, 'POST', '{}'],
      ['an admin note\'s action under a signed note id', `${WP}/wc-analytics/admin/notes/-3/action/4`, 'POST', '{}'],
      ['the onboarding profile', `${WP}/wc-admin/onboarding/profile`, 'POST', '{"store_email":"a@example.test","is_agree_marketing":true}'],
      ['an order receipt', `${WP}/wc/v3/orders/5/receipt`, 'POST', '{"expiration_days":365}'],
      ['a new user', `${WP}/wp/v2/users`, 'POST', '{"username":"a","email":"a@example.test","password":"x"}'],
      ['an application password', `${WP}/wp/v2/users/7/application-passwords`, 'POST', '{"name":"x"}'],
      ['an application password on the current user', `${WP}/wp/v2/users/me/application-passwords/0f7e`, 'POST', '{"name":"x"}'],
      // Code that runs on the shop: every write to a plugins or themes route counts.
      ['a plugin installed from the plugin directory and activated', `${WP}/wp/v2/plugins`, 'POST', '{"slug":"hello-dolly","status":"active"}'],
      ['a plugin activated', `${WP}/wp/v2/plugins/akismet/akismet`, 'PUT', '{"status":"active"}'],
      ['a plugin activated by PATCH', `${WP}/wp/v2/plugins/hello`, 'PATCH', '{"status":"network-active"}'],
      ['a plugin deleted', `${WP}/wp/v2/plugins/akismet/akismet`, 'DELETE', undefined],
      ['a plugin installed behind a rest_route', 'https://shop.example.com/?rest_route=/wp/v2/plugins', 'POST', '{"slug":"hello-dolly"}'],
      ['a plugin installed under a renamed prefix', 'https://shop.example.com/api/wp/v2/plugins', 'POST', '{"slug":"hello-dolly"}'],
      ['a plugin installed under a renamed prefix, past a line break', 'https://shop.example.com/api/wp/v2/plugins%0A', 'POST', '{"slug":"hello-dolly"}'],
      ['a plugin installed by the admin', `${WP}/wc-admin/plugins/install`, 'POST', '{"plugins":"jetpack"}'],
      ['a plugin activated by the admin', `${WP}/wc-admin/plugins/activate`, 'POST', '{"plugins":"jetpack"}'],
      ['a plugin installed and activated during onboarding', `${WP}/wc-admin/onboarding/plugins/install-and-activate`, 'POST', '{"plugins":["jetpack"]}'],
      ['a plugin installed and activated during onboarding, later', `${WP}/wc-admin/onboarding/plugins/install-and-activate-async`, 'POST', '{"plugins":["jetpack"]}'],
      ['a theme installed during onboarding', `${WP}/wc-admin/onboarding/themes/install`, 'POST', '{"theme":"storefront"}'],
      ['a theme switched to during onboarding', `${WP}/wc-admin/onboarding/themes/activate`, 'POST', '{"theme":"storefront"}'],
      ['a theme uploaded', `${WP}/wc-admin/themes`, 'POST', '--x\r\nContent-Disposition: form-data; name="pluginzip"; filename="t.zip"\r\n\r\nPK\r\n--x--'],
      ['an installed plugin activated from the marketing overview', `${WP}/wc-admin/marketing/overview/activate-plugin`, 'POST', '{"plugin":"akismet"}'],
      ['an installed plugin activated from the marketing overview under a renamed prefix, past a line break', 'https://shop.example.com/api/wc-admin/marketing/overview/activate-plugin%0A', 'POST', '{"plugin":"akismet"}'],
      // The admin's plugins routes that connect the shop to WooCommerce.com, or return the link that
      // starts a payment provider's connection, count as well.
      ['the shop connected to WooCommerce.com', `${WP}/wc-admin/plugins/finish-wccom-connect`, 'POST', '{"request_token":"x"}'],
      ['a request for the link that starts a WooPayments connection', `${WP}/wc-admin/plugins/connect-wcpay`, 'POST', '{}'],
      ['a plugin installed by the admin behind a rest_route', 'https://shop.example.com/?rest_route=/wc-admin/plugins/install', 'POST', '{"plugins":"jetpack"}'],
      ['a plugin installed by the admin under a renamed prefix, past a line break', 'https://shop.example.com/api/wc-admin/plugins/install%0A', 'POST', '{"plugins":"jetpack"}'],
      // The store currency and the shop's account at WooCommerce.com: every write under these routes counts.
      ['the store currency set to a country\'s', `${WP}/wc-admin/onboarding/profile/update-store-currency-and-measurement-units`, 'POST', '{"country_code":"US"}'],
      ['the store currency set behind a rest_route', 'https://shop.example.com/?rest_route=/wc-admin/onboarding/profile/update-store-currency-and-measurement-units', 'POST', '{"country_code":"US"}'],
      ['a WooCommerce.com subscription connected', `${WP}/wc/v3/marketplace/subscriptions/connect`, 'POST', '{"product_key":"x"}'],
      ['a WooCommerce.com subscription disconnected', `${WP}/wc/v3/marketplace/subscriptions/disconnect`, 'POST', '{"product_key":"x"}'],
      ['a subscribed plugin activated', `${WP}/wc/v3/marketplace/subscriptions/activate-plugin`, 'POST', '{"product_key":"x"}'],
      ['a subscription\'s automatic updates switched', `${WP}/wc/v3/marketplace/subscriptions/auto-update`, 'POST', '{"product_key":"x"}'],
      ['a product installed by WooCommerce.com\'s installer', `${WP}/wccom-site/v3/installer`, 'POST', '{"product-id":1}'],
      ['WooCommerce.com\'s installer reset', `${WP}/wccom-site/v3/installer/reset`, 'POST', '{}'],
      ['the shop disconnected from WooCommerce.com', `${WP}/wccom-site/v3/connection/disconnect`, 'POST', '{}'],
      ['a product installed by WooCommerce.com\'s installer under a renamed prefix, past a line break', 'https://shop.example.com/api/wccom-site/v3/installer%0A', 'POST', '{"product-id":1}'],
      ['a preview of a shop email sent to an address', `${WP}/woocommerce-email-editor/v1/send_preview_email`, 'POST', '{"email":"a@example.test","postId":5}'],
      ['an email\'s content reset', `${WP}/woocommerce-email-editor/v1/emails/5/reset`, 'POST', '{}'],
      ['a preview of a shop email under a renamed prefix, past a line break', 'https://shop.example.com/api/woocommerce-email-editor/v1/send_preview_email%0A', 'POST', '{"email":"a@example.test","postId":5}'],
      // A shop email WordPress serves as a post: every write to it counts, the field that sets who
      // receives it over REST, the editor page's field and its content alike.
      ['a shop email\'s recipient', `${WP}/wp/v2/woo_email/5`, 'POST', '{"woocommerce_data":{"subject":"x","recipient":"a@example.test"}}'],
      ['a shop email\'s copies by PUT', `${WP}/wp/v2/woo_email/5`, 'PUT', '{"woocommerce_data":{"preheader":"x","bcc":"a@example.test"}}'],
      ['a new shop email with a recipient', `${WP}/wp/v2/woo_email`, 'POST', '{"title":"x","woocommerce_data":{"subject":"x","recipient":"a@example.test"}}'],
      ['a shop email\'s recipient behind a rest_route', 'https://shop.example.com/?rest_route=/wp/v2/woo_email/5', 'POST', '{"woocommerce_data":{"subject":"x","recipient":"a@example.test"}}'],
      ['a shop email\'s recipient under a renamed prefix', 'https://shop.example.com/api/wp/v2/woo_email/5', 'POST', '{"woocommerce_data":{"subject":"x","recipient":"a@example.test"}}'],
      ['a shop email\'s recipient under a renamed prefix, past a line break', 'https://shop.example.com/api/wp/v2/woo_email/5%0A', 'POST', '{"woocommerce_data":{"subject":"x","recipient":"a@example.test"}}'],
      ['a shop email\'s editor-page field', `${WP}/wp/v2/woo_email/5`, 'POST', '{"email_data":{"subject":"x","recipient":"a@example.test"}}'],
      ['a shop email\'s draft published through its autosave', `${WP}/wp/v2/woo_email/5/autosaves`, 'POST', '{"content":"x","status":"publish"}'],
      ['a shop email\'s content', `${WP}/wp/v2/woo_email/5`, 'POST', '{"title":"x","content":"x"}'],
      ['a shop email deleted', `${WP}/wp/v2/woo_email/5`, 'DELETE', undefined],
      ['an order status nested in the legacy API', 'https://shop.example.com/wc-api/v3/orders/5', 'PUT', '{"order":{"status":"completed"}}'],
      ['a customer nested in the legacy API', 'https://shop.example.com/wc-api/v2/customers/5', 'PUT', '{"customer":{"email":"a@example.test"}}'],
      ['a WordPress batch', `${WP}/batch/v1`, 'POST', '{"requests":[{"method":"PUT","path":"/wc/v3/orders/5","body":{"status":"completed"}}]}'],
      ['a WordPress batch behind a rest_route', 'https://shop.example.com/?rest_route=/batch/v1', 'POST', '{"requests":[]}'],
      // WordPress lets a site rename the prefix the batch route is served under.
      ['a batch route on a host that does not look like WordPress', 'https://api.example.com/batch/v1', 'POST', '{"requests":[]}'],
      ['a legacy API resource other than an order', 'https://shop.example.com/wc-api/v3/coupons/5', 'PUT', '{"coupon":{"amount":"10"}}'],
      ['a legacy API route with a format suffix', 'https://shop.example.com/wc-api/v3/orders.json', 'PUT', '{"order":{"status":"completed"}}'],
      // The legacy API also takes its route from query variables, on any path.
      ['a legacy API route in the query', 'https://shop.example.com/?wc-api-version=3&wc-api-route=/orders/5', 'PUT', '{"order":{"status":"completed"}}'],
      ['a legacy API route in the query on a path no entry names', 'https://shop.example.com/shop/x?wc-api-route=/orders/5', 'POST', '{}'],
      ['a legacy API route in a percent-encoded query name', 'https://shop.example.com/?wc%2Dapi-route=/orders/5', 'PUT', '{}'],
      ['a legacy API route in a query name encoded twice', 'https://shop.example.com/?w%2563-api-route=/orders/5', 'PUT', '{}'],
      ['a legacy API route in a query name encoded twice in upper case', 'https://shop.example.com/?wc%252D%41PI-route=/orders/5', 'PUT', '{}'],
      ['a legacy API route in a %u-encoded query name', 'https://shop.example.com/?%u0077c-api-route=/orders/5', 'PUT', '{}'],
      ['a legacy API route in a form body', 'https://shop.example.com/', 'POST', 'wc-api-version=3&wc-api-route=%2Forders%2F5&order%5Bstatus%5D=completed'],
      ['a legacy API route in a multipart part', 'https://shop.example.com/', 'POST', '--x\r\nContent-Disposition: form-data; name="WC-API-ROUTE"\r\n\r\n/orders/5\r\n--x--'],
      ['a legacy API route in a JSON key with an escape', 'https://shop.example.com/', 'POST', '{"wc\\u002dapi-route":"/orders/5"}'],
    ] as const)('holds %s', (_how, url, method, body) => {
      expect(isOutboundEffectFieldWrite(url, method, body, JSON_CT)).toBe(true);
    });
    it('holds a user deleted by a method override header, and says why; a user name sent the same way keeps its flow', () => {
      const user = `${WP}/wp/v2/users/7?force=true&reassign=1`;
      const override = { ...JSON_CT, 'X-HTTP-Method-Override': 'DELETE' };
      expect(isOutboundEffectFieldWrite(user, 'POST', '{}', override)).toBe(true);
      expect(outboundEffectReasons(user, 'POST', '{}', override)).toEqual(['WordPress deletes this user, who can no longer sign in, and hands their posts to another user or deletes them']);
      expect(isOutboundEffectFieldWrite(user, 'POST', '{"name":"Ada"}', JSON_CT)).toBe(false);
    });
    it.each([
      ['a note for the shop only', `${WP}/wc/v3/orders/5/notes`, 'POST', '{"note":"called the customer"}'],
      ['a note for the shop only on the v4 route', `${WP}/wc/v4/order-notes`, 'POST', '{"order_id":5,"note":"called the customer"}'],
      ['a refund preview on the v4 route', `${WP}/wc/v4/refunds/preview`, 'POST', '{"order_id":5}'],
      ['a fulfillment that notifies no one', `${WP}/wc/v3/orders/5/fulfillments`, 'POST', '{"is_fulfilled":true}'],
      ['a fulfillment that notifies no one on the v4 route', `${WP}/wc/v4/fulfillments/9`, 'PUT', '{"entity_id":5,"is_fulfilled":true}'],
      ['a fulfillment deleted on the v4 route without notifying', `${WP}/wc/v4/fulfillments/9`, 'DELETE', undefined],
      ['an ordinary order field on the v4 route', `${WP}/wc/v4/orders/5`, 'PUT', '{"customer_note":"call first"}'],
      ['a user name', `${WP}/wp/v2/users/7`, 'POST', '{"name":"Ada"}'],
      ['a user name sent with PUT', `${WP}/wp/v2/users/7`, 'PUT', '{"name":"Ada"}'],
      ['a deletion below a user', `${WP}/wp/v2/users/7/posts/3`, 'DELETE', undefined],
      ['a customer\'s name', `${WP}/wc/v3/customers/5`, 'PUT', '{"first_name":"Ada"}'],
      ['a deletion below a customer', `${WP}/wc/v3/customers/5/downloads/3`, 'DELETE', undefined],
      ['a field named only as a value on a user', `${WP}/wp/v2/users/7`, 'POST', '{"description":"email"}'],
      ['a path below a refund', `${WP}/wc/v3/orders/5/refunds/7/x`, 'POST', '{"amount":"10.00"}'],
      ['a path below a payment gateway', `${WP}/wc/v3/payment_gateways/bacs/x`, 'PUT', '{"enabled":true}'],
      // A site setting that sets neither the admin address nor the sign-in address keeps its flow.
      ['the site\'s title', `${WP}/wp/v2/settings`, 'POST', '{"title":"Shop","description":"email"}'],
      ['a field that names a setting only as a value', `${WP}/wp/v2/settings`, 'POST', '{"timezone":"url"}'],
      ['a route below the site settings', `${WP}/wp/v2/settings/x`, 'POST', '{"email":"a@example.test"}'],
      // Another API whose path holds `wp/v1` keeps its flow where its path is clean.
      ['a path of another API that holds wp/v1', 'https://api.example.com/x/wp/v1/items/5', 'PUT', '{"status":"x"}'],
      ['a path of another API that holds batch/v1', 'https://api.example.com/x/batch/v1/items/5', 'PUT', '{"status":"x"}'],
      // A namespace only starts like WooCommerce's when a hyphen follows `wc`.
      ['a user posts route', `${WP}/wp/v2/users/7/posts`, 'POST', '{"email":"a@example.test"}'],
      // A route whose name only starts like the plugins or themes route keeps its flow.
      ['a route whose name only starts like the plugins route', `${WP}/wp/v2/plugins-report`, 'POST', '{"slug":"x"}'],
      ['a route under the admin whose name only starts like its plugins route', `${WP}/wc-admin/pluginsx/install`, 'POST', '{"plugins":"x"}'],
      ['a route under the admin whose name only starts like its themes route', `${WP}/wc-admin/themes-report`, 'POST', '{}'],
      // A route whose name only starts like the onboarding profile, and routes whose name only starts like these, keep their flow.
      ['a route under the admin whose name only starts like the onboarding profile', `${WP}/wc-admin/onboarding/profilex`, 'POST', '{"industry":["x"]}'],
      ['a post type whose name only starts like the shop emails', `${WP}/wp/v2/woo_emails/5`, 'POST', '{"email_data":{"subject":"x"}}'],
      ['a template part', `${WP}/wp/v2/template-parts/twentytwentyfive//header`, 'POST', '{"content":"<p>x</p>"}'],
      ['a route whose name only starts like the templates route', `${WP}/wp/v2/templates-report`, 'POST', '{"content":"<p>x</p>"}'],
      ['a route under the admin whose name only starts like the blueprint routes', `${WP}/wc-admin/blueprintx/import-step`, 'POST', '{}'],
      ['a route under the admin whose name only starts like the launch routes', `${WP}/wc-admin/launch-your-storex/initialize-coming-soon`, 'POST', '{}'],
      ['a file whose name only starts like the XML-RPC endpoint', 'https://shop.example.com/xmlrpc.phpx', 'POST', '{}'],
      ['a file whose name only ends like the XML-RPC endpoint', 'https://shop.example.com/myxmlrpc.php', 'POST', '{}'],
      ['a route under the admin whose name only starts like the mobile app routes', `${WP}/wc-admin/mobile-appx/qr-login-token`, 'POST', '{}'],
      ['an item added to the cart', `${WP}/wc/store/v1/cart/add-item`, 'POST', '{"id":5,"quantity":1}'],
      ['the onboarding progress', `${WP}/wc-admin/onboarding/profile/progress/core-profiler/complete`, 'POST', '{"step":"x"}'],
      ['an admin note marked as read', `${WP}/wc-analytics/admin/notes/3`, 'PUT', '{"is_read":true}'],
      ['a fulfillment\'s meta', `${WP}/wc/v3/orders/5/fulfillments/2/metadata`, 'POST', '{}'],
    ] as const)('holds nothing for %s', (_how, url, method, body) => {
      expect(isOutboundEffectFieldWrite(url, method, body, JSON_CT)).toBe(false);
    });
    // Routes no entry names, outside what WordPress and WooCommerce serve themselves: a plugin's
    // own route, held at its door by that reason alone, never by an entry's.
    it.each([
      ['an options route under another namespace than WooCommerce', `${WP}/myplugin/v1/options`, 'POST', '{"x":"1"}'],
      ['a plugin\'s settings route outside WooCommerce\'s namespace', `${WP}/stripe/v1/account_keys`, 'POST', '{"secret_key":"x"}'],
      ['a route under WooCommerce whose name only starts like a payment plugin', `${WP}/wc/v3/payments_report`, 'POST', '{}'],
      ['an order status under a namespace that only starts with wc', `${WP}/wcx-push/orders/5`, 'PUT', '{"status":"completed"}'],
      ['an order status under a namespace with an empty hyphenated part', `${WP}/wc--x/orders/5`, 'PUT', '{"status":"completed"}'],
      ['a path below the batch route', `${WP}/batch/v1/x`, 'POST', '{}'],
      ['a plugins route of another plugin\'s namespace', `${WP}/myplugin/v1/plugins/install`, 'POST', '{"plugins":"x"}'],
      ['a route under WooCommerce whose name only starts like the marketplace', `${WP}/wc/v3/marketplacex/subscriptions/connect`, 'POST', '{}'],
      ['a namespace that only starts like WooCommerce.com\'s', `${WP}/wccom-sitex/v3/installer`, 'POST', '{}'],
      ['a namespace that only starts like the email editor\'s', `${WP}/woocommerce-email-editorx/v1/send_preview_email`, 'POST', '{"email":"a@example.test"}'],
      ['a namespace that only ends like WooCommerce.com\'s', `${WP}/my-wccom-site/v3/installer`, 'POST', '{}'],
      ['a namespace that only ends like the email editor\'s', `${WP}/my-woocommerce-email-editor/v1/send_preview_email`, 'POST', '{"email":"a@example.test"}'],
      ['a namespace whose name only starts like the abilities route', `${WP}/wp-abilitiesx/v1/abilities/woocommerce/order-update-status/run`, 'POST', '{}'],
      ['a namespace whose name only ends like the abilities route', `${WP}/my-wp-abilities/v1/abilities/woocommerce/order-update-status/run`, 'POST', '{}'],
      ['an ordinary write to a route under the MCP namespace that is not the adapter\'s', `${WP}/mcp/other-server`, 'POST', '{"name":"x"}'],
      ['a route whose name only starts like WooCommerce\'s MCP route', `${WP}/woocommerce/mcpx`, 'POST', '{}'],
      ['a namespace whose name only starts like Jetpack\'s', `${WP}/jetpackx/v4/connection/register`, 'POST', '{}'],
      ['a route whose name only starts like the store checkout', `${WP}/wc/store/v1/checkoutx`, 'POST', '{}'],
      ['PayPal\'s shipping callback', `${WP}/wc/v3/paypal-standard/update-shipping`, 'POST', '{}'],
      ['a payment at PayPal cancelled back to a draft', `${WP}/wc/v3/paypal-buttons/cancel-payment`, 'POST', '{}'],
    ] as const)('holds %s only at a plugin\'s door', (_how, url, method, body) => {
      expect(outboundEffectReasons(url, method, body, JSON_CT)).toEqual([PLUGIN_DOOR_SAYS.rest]);
    });
    // No read counts, these routes' included: a read of a setting, a payment gateway or the stored
    // options keeps its flow.
    it.each([
      ['a setting', `${WP}/wc/v3/settings/email_new_order/recipient`],
      ['a settings group', `${WP}/wc/v3/settings/email_new_order`],
      ['a payment gateway', `${WP}/wc/v3/payment_gateways/bacs`],
      ['the payment gateways', `${WP}/wc/v3/payment_gateways`],
      ['the stored options', `${WP}/wc-admin/options?options=woocommerce_bacs_accounts`],
      ['the site settings', `${WP}/wp/v2/settings`],
      ['Stripe\'s account keys', `${WP}/wc/v3/wc_stripe/account_keys`],
      ['the test helper\'s options', `${WP}/wc-admin-test-helper/options`],
      ['the list of plugins', `${WP}/wp/v2/plugins`],
      ['WooCommerce\'s email template', `${WP}/wp/v2/templates/twentytwentyfive//wooemailtemplate`],
      ['a page template', `${WP}/wp/v2/templates/twentytwentyfive//page`],
      ['the list of templates', `${WP}/wp/v2/templates`],
      ['whether a blueprint may be imported', `${WP}/wc-admin/blueprint/import-allowed`],
      ['the count of the shop\'s WooPayments test orders', `${WP}/wc-admin/launch-your-store/woopayments/test-orders/count`],
      ['whether the launch survey is completed', `${WP}/wc-admin/launch-your-store/survey-completed`],
      ['the XML-RPC endpoint', 'https://shop.example.com/xmlrpc.php'],
      ['a read-only ability, run as it runs', `${WP}/wp-abilities/v1/abilities/woocommerce/orders-query/run?input[status]=processing`],
      ['the list of abilities', `${WP}/wp-abilities/v1/abilities`],
      ['the MCP adapter\'s default route', `${WP}/mcp/mcp-adapter-default-server`],
      ['whether the mobile app may sign in', `${WP}/wc-admin/mobile-app/qr-login-availability`],
      ['the site\'s connection to WordPress.com', `${WP}/jetpack/v4/connection`],
      ['the system tools', `${WP}/wc/v3/system_status/tools`],
      ['the onboarding profile', `${WP}/wc-admin/onboarding/profile`],
      ['the store cart', `${WP}/wc/store/v1/cart`],
      ['a plugin', `${WP}/wp/v2/plugins/akismet/akismet`],
      ['the admin\'s active plugins', `${WP}/wc-admin/plugins/active`],
      ['the admin\'s installed plugins', `${WP}/wc-admin/plugins/installed`],
      ['an install the admin runs', `${WP}/wc-admin/plugins/install/status/job_1`],
      ['an install onboarding scheduled', `${WP}/wc-admin/onboarding/plugins/scheduled-installs/job_1`],
      ['the plugins the marketing overview lists', `${WP}/wc-admin/marketing/overview/installed-plugins`],
      ['the shop\'s WooCommerce.com subscriptions', `${WP}/wc/v3/marketplace/subscriptions`],
      ['the link that installs a subscribed product', `${WP}/wc/v3/marketplace/subscriptions/install-url?product_key=x`],
      ['the state of an install WooCommerce.com runs', `${WP}/wccom-site/v3/installer/5/state`],
      ['the shop\'s connection to WooCommerce.com', `${WP}/wccom-site/v3/connection/status`],
      ['the email editor\'s personalization tags', `${WP}/woocommerce-email-editor/v1/personalization_tags`],
      ['a shop email', `${WP}/wp/v2/woo_email/5?context=edit`],
      ['a shop email\'s autosaves', `${WP}/wp/v2/woo_email/5/autosaves`],
    ] as const)('keeps the flow of a read of %s, as of every read', (_how, url) => {
      expect(isOutboundEffectFieldWrite(url, 'GET', undefined, {})).toBe(false);
    });
    // A bulk run plans a write of its after-state and reads it as the http tool does: it holds
    // these too, and the owner reads what each one sets off.
    it.each([
      ['the site\'s admin address', `${WP}/wp/v2/settings`, { email: 'a@example.test' }, 'email', 'data_to_third_party',
        'WordPress changes the site\'s admin address, which receives the shop\'s order mail when an email has no recipient of its own'],
      ['the address of the site\'s sign-in and admin pages', `${WP}/wp/v2/settings`, { url: 'https://x.example' }, 'url', 'credential',
        'WordPress changes the address of the site\'s sign-in and admin pages and of the scripts its pages load, the payment pages included, so the shop\'s administrators sign in at the new address from then on'],
      // Both in one write: the admin address is read first.
      ['the admin address beside the sign-in address', `${WP}/wp/v2/settings`, { url: 'https://x.example', email: 'a@example.test' }, 'email', 'data_to_third_party',
        'WordPress changes the site\'s admin address, which receives the shop\'s order mail when an email has no recipient of its own'],
      ['a payment plugin\'s keys', `${WP}/wc/v3/wc_stripe/account_keys`, { secret_key: 'x' }, null, 'money',
        'a payment plugin\'s settings decide with which account and keys the shop takes its payments, and where they are paid out'],
      ['the test helper\'s options', `${WP}/wc-admin-test-helper/options`, { options: [] }, null, 'money',
        'WooCommerce\'s test helper writes or deletes any stored option, installs a WooCommerce build from any address, completes a checkout without a payment or turns the shop\'s mail off'],
      // What the admin options route reaches depends on WooCommerce's version, and the reason says so.
      ['the admin\'s stored options', `${WP}/wc-admin/options`, { users_can_register: '1', default_role: 'administrator' }, null, 'money',
        'WooCommerce\'s stored options decide where the shop\'s payments go, and on older WooCommerce versions a write here can change any stored option, among them whether anyone may sign up and which role a new account gets, administrator included'],
      ['a plugin installed and activated', `${WP}/wp/v2/plugins`, { slug: 'hello-dolly', status: 'active' }, null, 'credential',
        'WordPress installs, activates, deactivates or deletes a plugin, and an active plugin\'s code runs on the shop with every right the site has'],
      ['a plugin the admin installs', `${WP}/wc-admin/plugins/install`, { plugins: 'jetpack' }, null, 'credential',
        'WooCommerce connects the shop to a WooCommerce.com account, or installs or activates a plugin or a theme, whose code then runs on the shop with every right the site has'],
      ['an installed plugin the marketing overview activates', `${WP}/wc-admin/marketing/overview/activate-plugin`, { plugin: 'akismet' }, null, 'credential',
        'WooCommerce connects the shop to a WooCommerce.com account, or installs or activates a plugin or a theme, whose code then runs on the shop with every right the site has'],
      ['the store currency', `${WP}/wc-admin/onboarding/profile/update-store-currency-and-measurement-units`, { country_code: 'US' }, null, 'money',
        'WooCommerce switches the store currency, its number format and its weight and size units to those of a country, and every price then shows its stored amount in that currency, rounded to that country\'s number of decimals'],
      ['a WooCommerce.com subscription', `${WP}/wc/v3/marketplace/subscriptions/connect`, { product_key: 'x' }, null, 'credential',
        'WooCommerce connects or disconnects the shop\'s WooCommerce.com subscriptions, switches their automatic updates, or activates a subscribed plugin or theme, whose code then runs on the shop with every right the site has'],
      ['an install by WooCommerce.com', `${WP}/wccom-site/v3/installer`, { 'product-id': 1 }, null, 'credential',
        'WooCommerce.com\'s routes on the shop disconnect the shop from WooCommerce.com, reset the installation of a WooCommerce.com product, or install one, whose code then runs on the shop with every right the site has'],
      ['a preview of a shop email', `${WP}/woocommerce-email-editor/v1/send_preview_email`, { email: 'a@example.test', postId: 5 }, null, 'third_party_mail',
        'WooCommerce\'s email editor sends a preview of a shop email to the address the request names, or resets, rewrites or restores an email\'s content'],
      ['the order of the payment providers', `${WP}/wc-admin/settings/payments/providers/order`, { order_map: {} }, null, 'money',
        'WooCommerce\'s payments settings decide which payment methods the shop offers and in which order, and connect, disconnect or reset its WooPayments account'],
      ['WooPayments\' account reset under the admin\'s payments settings', `${WP}/wc-admin/settings/payments/woopayments/onboarding/reset`, {}, null, 'money',
        'WooCommerce\'s payments settings decide which payment methods the shop offers and in which order, and connect, disconnect or reset its WooPayments account'],
      ['a settings group beside the payments settings', `${WP}/wc/v3/settings/general/woocommerce_currency`, { value: 'EUR' }, null, 'data_to_third_party',
        'WooCommerce\'s settings decide, among other things, where the shop sends its order mail, with the order\'s and the customer\'s data'],
      ['a shop email\'s recipient', `${WP}/wp/v2/woo_email/5`, { woocommerce_data: { subject: 'x', recipient: 'a@example.test' } }, null, 'data_to_third_party',
        'WooCommerce changes what this shop email says, who receives it or a copy of it, or whether it is sent at all, and an order email carries the order\'s and the customer\'s data'],
    ] as const)('holds %s from a bulk run, and says what it sets off', (_how, url, body, field, effect, says) => {
      expect(outboundEffectField(url, body)).toEqual({ field, effect, says });
    });
    // A URL is sent as it parses: a tab or line break inside it is dropped before it is sent.
    it.each([
      ['a tab', 'https://shop.example.com/shop/x?w\tc-api-route=/orders/5'],
      ['a line feed', 'https://shop.example.com/shop/x?wc-\napi-route=/orders/5'],
      ['a carriage return', 'https://shop.example.com/shop/x?wc-ap\ri-route=/orders/5'],
    ] as const)('holds a legacy API name in the query that holds %s', (_how, url) => {
      expect(isOutboundEffectFieldWrite(url, 'POST', '{"order":{"status":"completed"}}', JSON_CT)).toBe(true);
    });
    // The URL as written counts too: a backslash in its path is sent as a slash, which parts the name.
    it('holds a legacy API name in the URL as written that the URL as parsed does not hold', () => {
      const url = 'https://shop.example.com/wc\\u002dapi/x';
      expect(new URL(url).href).toBe('https://shop.example.com/wc/u002dapi/x');
      expect(isOutboundEffectFieldWrite(url, 'POST', '{}', JSON_CT)).toBe(true);
    });
    // A request held because what it does cannot be named says why, in the reason that holds it.
    it.each([
      ['a route WordPress may read another way', 'https://shop.example.com/wp-json/x%2526y', '{}', JSON_CT, 'WordPress may route this request to another resource than its address names'],
      ['the name of the legacy API', 'https://shop.example.com/shop/x?wc-api-route=/orders/5', '{}', JSON_CT, "WooCommerce's legacy API may act on this request"],
      // A WooCommerce namespace of several hyphenated parts marks a path WordPress serves, without its prefix as well.
      ['a route WordPress may read another way under a namespace of three parts', 'https://shop.example.com/api/wc-admin-email/a+b', '{}', JSON_CT, 'WordPress may route this request to another resource than its address names'],
      ['a multipart part that is not read', 'https://api.example.com/items/5', '--b\r\nContent-Type: text/plain\r\n\r\nx\r\n--b--\r\n', { 'Content-Type': 'multipart/form-data; boundary=b' }, 'a part of this request cannot be read here, so what it sets is not known'],
      // Where two reasons hold, the sentence follows a fixed order: the legacy API, then a part not read, then the route.
      ['the name of the legacy API beside a multipart part that is not read', 'https://shop.example.com/shop/x?wc-api-route=/orders/5', '--b\r\nContent-Type: text/plain\r\n\r\nx\r\n--b--\r\n', { 'Content-Type': 'multipart/form-data; boundary=b' }, "WooCommerce's legacy API may act on this request"],
      ['a multipart part that is not read on a route WordPress may read another way', 'https://shop.example.com/wp-json/x%2526y', '--b\r\nContent-Type: text/plain\r\n\r\nx\r\n--b--\r\n', { 'Content-Type': 'multipart/form-data; boundary=b' }, 'a part of this request cannot be read here, so what it sets is not known'],
    ] as const)('says why it holds %s', (_how, url, body, headers, says) => {
      expect(outboundEffectOfWrite(url, 'POST', body, headers)).toEqual({ field: null, effect: 'data_to_third_party', says });
    });
    describe('a multipart body', () => {
      const MULTIPART = { 'Content-Type': 'multipart/form-data; boundary=b' };
      it.each([
        ['a part whose name runs over two lines', '--b\r\nContent-Disposition: form-data; name="wc\r\n-api-route"\r\n\r\n/orders/5\r\n--b--'],
        ['a part with only a Content-Type', '--b\r\nContent-Type: text/plain\r\n\r\nx\r\n--b--\r\n'],
      ] as const)('holds %s, which is not read, on a path no entry names', (_how, body) => {
        expect(isOutboundEffectFieldWrite('https://api.example.com/items/5', 'POST', body, MULTIPART)).toBe(true);
      });
      it('holds nothing for a body not declared as multipart whose part is not read, on a path no entry names', () => {
        expect(isOutboundEffectFieldWrite('https://api.example.com/items/5', 'POST', "--b\r\nContent-Disposition: form-data; name='title'\r\n\r\nx\r\n--b--")).toBe(false);
      });
      it('holds a body declared as multipart that is too large to read, on a path no entry names', () => {
        const body = `--b\r\nContent-Disposition: form-data; name="title"\r\n\r\n${'x'.repeat(GATE_READ_MAX_BYTES)}\r\n--b--`;
        expect(isOutboundEffectFieldWrite('https://api.example.com/items/5', 'POST', body, MULTIPART)).toBe(true);
      });
      it('holds nothing for a part that is read, on a path no entry names', () => {
        expect(isOutboundEffectFieldWrite('https://api.example.com/items/5', 'POST', '--b\r\nContent-Disposition: form-data; name="title"\r\n\r\nx\r\n--b--', MULTIPART)).toBe(false);
      });
    });
    // A write under the legacy API's path says what that API does, not only that the route is unclear.
    it.each([
      ['an order', 'https://shop.example.com/wc-api/v3/orders/5'],
      ['a route with a format suffix', 'https://shop.example.com/wc-api/v3/orders.json'],
      ['a resource other than an order', 'https://shop.example.com/wc-api/v3/coupons/5'],
    ] as const)('names the legacy API for a write to %s', (_how, url) => {
      expect(outboundEffectField(url, { order: { status: 'completed' } })).toMatchObject({ field: null, effect: 'money', says: expect.stringContaining('legacy WooCommerce API') as unknown });
    });
  });

  it('holds nothing for a multipart part in the strict form that names an ordinary field, nor on another API for any part header', () => {
    expect(isOutboundEffectFieldWrite(ORDER, 'POST', '--x\r\nContent-Disposition: form-data; name="customer_note"\r\n\r\nx\r\n--x--', { 'Content-Type': 'multipart/form-data; boundary=x' })).toBe(false);
    expect(isOutboundEffectFieldWrite(ORDER, 'POST', '--x\r\nContent-Disposition: form-data; name="file"; filename="a.pdf"\r\n\r\nx\r\n--x--', { 'Content-Type': 'multipart/form-data; boundary=x' })).toBe(false);
    expect(isOutboundEffectFieldWrite(ORDER, 'POST', '--x\r\nContent-Disposition: form-data; name="customer_note"\r\nContent-Type: text/plain\r\n\r\nhi\r\n--x\r\nContent-Disposition: form-data; name="file"; filename="a.pdf"\r\nContent-Type: application/pdf\r\n\r\n%PDF\r\n--x--\r\n', { 'Content-Type': 'multipart/form-data; boundary=x' })).toBe(false);
    expect(isOutboundEffectFieldWrite('https://api.example.com/v1/files', 'POST', "--x\r\nContent-Disposition: form-data; name='status'\r\n\r\nx\r\n--x--")).toBe(false);
  });

  it('holds a part a server cuts at another boundary than the first line names', () => {
    const body = '--x\r\nContent-Disposition: form-data; name="customer_note"\r\n\r\n--y\r\nContent-Disposition: form-data; name="status"\r\n\r\ncompleted\r\n--x--';
    expect(isOutboundEffectFieldWrite(ORDER, 'POST', body, { 'Content-Type': 'multipart/form-data; boundary=y' })).toBe(true);
  });

  it('holds a body declared as multipart whose part a server names without a Content-Disposition', () => {
    const MP = { 'Content-Type': 'multipart/form-data; boundary=B' };
    expect(isOutboundEffectFieldWrite(ORDER, 'POST', '--B\r\nContent-ID: status\r\n\r\ncompleted\r\n--B--\r\n', MP)).toBe(true);
    expect(isOutboundEffectFieldWrite(ORDER, 'POST', '--B\r\nContent-Type: text/plain\r\n\r\ncompleted\r\n--B--\r\n', MP)).toBe(true);
    expect(isOutboundEffectFieldWrite(ORDER, 'POST', '--B\r\nContent-ID: status\r\n\r\ncompleted\r\n--B--\r\n', { 'Content-Type': 'application/json', 'content-type': 'multipart/mixed; boundary=B' })).toBe(true);
    expect(isOutboundEffectFieldWrite(ORDER, 'POST', '--B\r\nContent-Disposition: form-data; name="customer_note"\r\n\r\nhi\r\n--C\r\nContent-ID: status\r\n\r\ncompleted\r\n--C--\r\n--B--', { 'Content-Type': 'multipart/form-data; boundary=C' })).toBe(true);
    // The same body read under its strict shape, with a Content-Disposition, holds nothing.
    expect(isOutboundEffectFieldWrite(ORDER, 'POST', '--B\r\nContent-Disposition: form-data; name="customer_note"\r\n\r\nhi\r\n--B--\r\n', MP)).toBe(false);
  });

  // A Content-Type sent under another spelling only adds readings, never leaves one out.
  it('reads every way under a Content-Type sent as Content_Type', () => {
    const PRODUCT = 'https://shop.example.com/wp-json/wc/v3/products/5';
    expect(effectiveWriteMethod('POST', { Content_Type: 'application/json' }, U, '{"x":"&_method=DELETE&y=","z":1}')).toBe('DELETE');
    expect(isOutboundEffectFieldWrite(PRODUCT, 'PUT', '{"description":"?a=1&type=pdf"}', { Content_Type: 'application/json' })).toBe(true);
    expect(isOutboundEffectFieldWrite(PRODUCT, 'PUT', '{"description":"?a=1&type=pdf"}', { 'Content-Type': 'application/json', Content_Type: 'application/json' })).toBe(true);
    expect(isOutboundEffectFieldWrite(ORDER, 'POST', 'Content-Disposition', { Content_Type: 'text/plain' })).toBe(true);
    expect(graphqlWrite({ Content_Type: 'application/json' }, '{"query":"mutation{a}"}')).toHaveProperty('refusal');
    // JSON under the alias is still JSON: a body that does not parse but names the key is not
    // read, and a value that is no method is refused.
    expect(effectiveWriteMethod('POST', { Content_Type: 'application/json' }, U, '//x\n{"_method":"DELETE"}')).toBe('DELETE');
    expect(effectiveWriteMethod('POST', { Content_Type: 'application/json' }, U, '{"_method":"DELETE\\u0000"}')).toBeNull();
  });

  it('reads a body as multipart only under a multipart type, or with no Content-Type', () => {
    const PRODUCT = 'https://shop.example.com/wp-json/wc/v3/products/5';
    const form = 'description=see+the+Content-Disposition+header';
    expect(isOutboundEffectFieldWrite(PRODUCT, 'PUT', form, { 'Content-Type': 'application/x-www-form-urlencoded' })).toBe(false);
    expect(isOutboundEffectFieldWrite(PRODUCT, 'PUT', form, { 'Content-Type': 'Multipart/Form-Data; boundary=x' })).toBe(true);
    expect(isOutboundEffectFieldWrite(PRODUCT, 'PUT', form, {})).toBe(true);
    expect(isOutboundEffectFieldWrite(PRODUCT, 'PUT', form)).toBe(true);
  });

  it('holds nothing for a doubly encoded path off WordPress', () => {
    expect(isOutboundEffectFieldWrite('https://git.example.com/api/v4/projects/group%252Fname/issues', 'PUT', '{"status":"completed"}')).toBe(false);
  });

  // PHP fills its form fields only for a form or multipart type: a body declared as JSON alone that
  // parses as JSON is read as JSON alone, and a JSON value that looks like a form names no field.
  describe('a body declared as JSON alone', () => {
    const PRODUCT = 'https://shop.example.com/wp-json/wc/v3/products/5';
    const LINK = '{"description":"<a href=\\"https://x.example/?id=1&type=pdf\\">sheet</a>"}';
    it.each([
      ['application/json', { 'Content-Type': 'application/json' }],
      ['application/json with a UTF-8 charset', { 'content-type': 'application/json; charset=UTF-8' }],
      // As written, and as the http tool rewrites it on a connected account (one header): alike.
      ['two Content-Type headers, both JSON', { 'Content-Type': 'application/json', 'content-type': 'application/json; charset=utf-8' }],
    ] as const)('is read as JSON alone under %s', (_how, headers) => {
      expect(isOutboundEffectFieldWrite(PRODUCT, 'PUT', LINK, headers)).toBe(false);
    });
    it.each([
      ['no Content-Type', {}],
      ['two Content-Type headers', { 'Content-Type': 'application/json', 'content-type': 'application/x-www-form-urlencoded' }],
      ['a list of types', { 'Content-Type': 'application/json, application/x-www-form-urlencoded' }],
      ['another parameter', { 'Content-Type': 'application/json; boundary=x' }],
      ['a form type', { 'Content-Type': 'application/x-www-form-urlencoded' }],
    ] as const)('is read every way under %s', (_how, headers) => {
      expect(isOutboundEffectFieldWrite(PRODUCT, 'PUT', LINK, headers)).toBe(true);
    });
    it('is read every way when it does not parse as JSON', () => {
      expect(isOutboundEffectFieldWrite(PRODUCT, 'PUT', '{"x":1,&type=pdf', { 'Content-Type': 'application/json' })).toBe(true);
    });
    it('a bulk run plans a product whose description holds a link with such a query', () => {
      expect(outboundEffectField(PRODUCT, { description: '<a href="https://x.example/?id=1&type=pdf">sheet</a>' })).toBeNull();
    });
    it('is read as JSON even when it is too large for the other readings, and still names its fields', () => {
      const large = `{"note":"${'x'.repeat(GATE_READ_MAX_BYTES)}"}`;
      expect(isOutboundEffectFieldWrite(PRODUCT, 'PUT', large, { 'Content-Type': 'application/json' })).toBe(false);
      expect(outboundEffectField(PRODUCT, { description: 'x'.repeat(GATE_READ_MAX_BYTES) })).toBeNull();
      expect(isOutboundEffectFieldWrite(PRODUCT, 'PUT', `{"stock_status":"instock","note":"${'x'.repeat(GATE_READ_MAX_BYTES)}"}`, { 'Content-Type': 'application/json' })).toBe(true);
    });
  });

  it('counts a body too large to read as setting every field, where the route is in the table or may be routed', () => {
    const large = `{"note":"${'x'.repeat(GATE_READ_MAX_BYTES)}"}`;
    expect(isOutboundEffectFieldWrite(ORDER, 'PUT', large)).toBe(true);
    // At the shop's root a large form body may carry a rest_route of its own.
    expect(isOutboundEffectFieldWrite('https://shop.example.com/', 'POST', large)).toBe(true);
    // CONTROL: on another API a large body keeps its grant.
    expect(isOutboundEffectFieldWrite('https://api.example.com/v1/items/5', 'PUT', large)).toBe(false);
  });
});

describe('isGraphqlEndpoint', () => {
  it.each([
    ['https://api.example.com/graphql', true],
    ['https://api.example.com/v1/graphql/', true],
    ['https://shop.example.com/admin/api/2024-01/graphql.json', true],
    ['https://api.example.com/GraphQL', true],
    ['https://graphql.example.com/v1/items', true],
    ['https://graphqlx.example.com/v1/items', true],
    ['https://api.example.com/%2567raphql', true],
    ['https://api.example.com/%E0/graphql', true],
    ['not a url', true],
    ['https://api.example.com/v1/items', false],
    ['https://api.example.com/a%20b', false],
    ['https://api.example.com/GRAPHQL.JSON', true],
    ['https://api.example.com/graphql.xml', true],
    ['https://api.example.com/graphql..', true],
    ['https://api.example.com/graphql%2E', true],
    ['https://api.example.com/graphqlx', false],
    ['https://api.example.com/graphqlish', false],
    ['https://api.example.com/api', false],
  ] as const)('%s → %s', (url, want) => {
    expect(isGraphqlEndpoint(url)).toBe(want);
  });
});

describe('graphqlWrite', () => {
  const JSON_CT = { 'Content-Type': 'application/json' };
  const body = (fields: Record<string, unknown>): string => JSON.stringify(fields);

  it.each([
    ['a read', { query: '{ viewer { login } }' }, false],
    ['a named read', { query: 'query Q { a }', operationName: 'Q', variables: { x: 1 }, extensions: {} }, false],
    ['a mutation', { query: 'mutation { a }' }, true],
    ['a subscription', { query: 'subscription S { a }' }, true],
    ['a mutation picked as the second operation', { query: 'query A { a } mutation B { b }', operationName: 'B' }, true],
    ['the word in upper case', { query: 'MUTATION { a }' }, true],
    ['the word as a field name prefix only', { query: '{ mutationCount }' }, false],
  ] as const)('%s → mutates %s', (_k, fields, mutates) => {
    expect(graphqlWrite(JSON_CT, body(fields))).toEqual({ mutates });
  });

  it('accepts application/json with charset utf-8', () => {
    expect(graphqlWrite({ 'content-type': 'application/json; charset=UTF-8' }, body({ query: '{ a }' }))).toEqual({ mutates: false });
  });

  it.each([
    ['no Content-Type', {}, body({ query: '{ a }' })],
    ['another media type', { 'Content-Type': 'application/graphql' }, '{ a }'],
    ['two Content-Type headers', { 'Content-Type': 'application/json', 'CONTENT-TYPE': 'application/json' }, body({ query: '{ a }' })],
    ['another charset', { 'Content-Type': 'application/json; charset=latin1' }, body({ query: '{ a }' })],
    ['an unbalanced quote around the charset', { 'Content-Type': 'application/json; charset="utf-8' }, body({ query: '{ a }' })],
    ['no body', JSON_CT, undefined],
    ['a batch array', JSON_CT, `[${body({ query: '{ a }' })}]`],
    ['a body that is not JSON', JSON_CT, 'query=%7Ba%7D'],
    ['a leading byte order mark', JSON_CT, `\uFEFF${body({ query: '{ a }' })}`],
    ['query named twice', JSON_CT, '{"query":"{ a }","query":"mutation { b }"}'],
    ['query named twice, once escaped', JSON_CT, '{"query":"{ a }","qu\\u0065ry":"mutation { b }"}'],
    ['a key named twice in a nested object', JSON_CT, '{"query":"{ a }","variables":{"x":1,"x":2}}'],
    ['a field other than the four', JSON_CT, body({ query: '{ a }', documentId: 'x' })],
    ['a persisted query', JSON_CT, body({ query: '{ a }', extensions: { persistedQuery: { version: 1, sha256Hash: 'x' } } })],
    ['extensions that are not an object', JSON_CT, body({ query: '{ a }', extensions: 'x' })],
    ['no query', JSON_CT, body({ operationName: 'A' })],
    ['a query that is not a string', JSON_CT, body({ query: { a: 1 } })],
  ] as const)('refuses %s', (_k, headers, sent) => {
    expect(graphqlWrite(headers, sent)).toHaveProperty('refusal');
  });

  it('CONTROL: the same key in two sibling objects is not a repeat', () => {
    expect(graphqlWrite(JSON_CT, '{"query":"{ a }","variables":{"a":{"x":1},"b":{"x":2}}}')).toEqual({ mutates: false });
  });

  it('a body nested far deeper than any request needs is read without throwing', () => {
    const deep = `{"query":"{ a }","variables":{"v":${'['.repeat(200_000)}${']'.repeat(200_000)}}}`;
    expect(graphqlWrite(JSON_CT, deep)).toEqual({ mutates: false });
  });
});

describe('bodyMayWriteGraphql — a body a GraphQL server on any path may run as a write', () => {
  const JSON_CT = { 'Content-Type': 'application/json' };
  it.each([
    ['a mutation under query', '{"query":"mutation{a}"}'],
    ['a named mutation with variables', '{"query":"mutation M($a:Int){a(x:$a)}"}'],
    ['a subscription', '{"query":"subscription{a}"}'],
    ['a comma after the word', '{"query":"mutation,{a}"}'],
    ['a comment after the word', '{"query":"mutation #c\\n{a}"}'],
    ['a directive', '{"query":"mutation @live {a}"}'],
    ['a # inside a string before it', '{"query":"query{a(s:\\"#\\")} mutation{b}"}'],
    ['the word escaped in JSON', '{"query":"\\u006dutation{a}"}'],
    ['the key in another case', '{"QUERY":"mutation{a}"}'],
    ['the word in another case (read wider than GraphQL)', '{"query":"MUTATION{a}"}'],
    ['a batch', '[{"query":"{a}"},{"query":"mutation{b}"}]'],
    ['a key named twice (a server may keep the first)', '{"query":"mutation{b}","query":"{a}"}'],
    ['a persisted query by documentId', '{"documentId":"abc","variables":{}}'],
    ['a persisted query by doc_id', '{"doc_id":"1"}'],
    ['a persisted query by queryId', '{"queryId":"1"}'],
    ['an Apollo persisted query', '{"extensions":{"persistedQuery":{"version":1,"sha256Hash":"x"}}}'],
  ])('JSON: %s', (_k, body) => {
    expect(bodyMayWriteGraphql(body, JSON_CT)).toBe(true);
  });

  it.each([
    ['a form pair', 'query=mutation%7Ba%7D'],
    ['a form pair after ;', 'x=1;query=mutation%7Ba%7D'],
    ['a form pair with %u', 'query=%u006Dutation%7Ba%7D'],
    ['a form key as PHP names it', 'query%5B%5D=mutation%7Ba%7D'],
    ['a persisted query in a form', 'documentId=abc'],
    ['a document as the whole body (application/graphql)', 'mutation { a }'],
  ])('other bodies: %s', (_k, body) => {
    expect(bodyMayWriteGraphql(body, { 'Content-Type': 'application/x-www-form-urlencoded' })).toBe(true);
  });

  it('reads every body as a form as well, one that parses as JSON included', () => {
    const FORM = { 'Content-Type': 'application/x-www-form-urlencoded' };
    expect(bodyMayWriteGraphql('{"a":"&query=%6Dutation%7Bx%7D&"}', FORM)).toBe(true);
    expect(bodyMayWriteGraphql('{"a":"&documentId=x&"}', FORM)).toBe(true);
    // CONTROL: the same JSON without the pair.
    expect(bodyMayWriteGraphql('{"a":"query mutation x"}', FORM)).toBe(false);
  });

  it('refuses a body a lenient server reads as JSON and JSON.parse does not', () => {
    // The word escaped, so only a JSON reading would see it.
    expect(bodyMayWriteGraphql('\ufeff{"query":"\\u006dutation{x}"}', {})).toBe(true);
    expect(bodyMayWriteGraphql('{"query":"\\u006dutation{x}"} x', {})).toBe(true);
    expect(bodyMayWriteGraphql('  [{"query":"\\u006dutation{x}"}]{}', {})).toBe(true);
    expect(bodyMayWriteGraphql('not json', { 'Content-Type': 'application/json' })).toBe(true);
    // CONTROL: a text body that is no JSON and names no write.
    expect(bodyMayWriteGraphql('Hallo, neue Mutation geplant', { 'Content-Type': 'text/plain' })).toBe(false);
  });

  it('a multipart body with an operations part, and a body that is not a string', () => {
    const multipart = '--b\r\nContent-Disposition: form-data; name="operations"\r\n\r\n{"query":"\\u006dutation{a}"}\r\n--b--';
    expect(bodyMayWriteGraphql(multipart, { 'content-type': 'multipart/form-data; boundary=b' })).toBe(true);
    expect(bodyMayWriteGraphql({ query: 'mutation{a}' }, JSON_CT)).toBe(true);
  });

  it.each([
    ['no body', undefined],
    ['an empty body', ''],
    ['a read under query', '{"query":"query{a}"}'],
    ['a read with a field named mutation', '{"query":"{ mutation }"}'],
    ['a REST body with the word as a key (the regression of an earlier cut)', '{"subscription":"premium"}'],
    ['a description that says Mutation (…)', '{"description":"Mutation (Variante) {neu}"}'],
    ['a longer word', '{"query":"mutations {a}"}'],
    ['a word that ends in it', '{"query":"{ remutation { a } }"}'],
    ['a search API whose query is an object', '{"query":{"match":{"text":"mutation{a}"}}}'],
    ['a form pair under another key', 'text=mutation%7Ba%7D&x=1'],
    ['a multipart upload without an operations part', '--b\r\nContent-Disposition: form-data; name="file"\r\n\r\nabc\r\n--b--'],
  ])('CONTROL, no write: %s', (_k, body) => {
    const type = body?.startsWith('--b') ? 'multipart/form-data; boundary=b' : body?.startsWith('{') ? 'application/json' : 'application/x-www-form-urlencoded';
    expect(bodyMayWriteGraphql(body, { 'content-type': type })).toBe(false);
  });

  it('reads in linear time: a long run of blanks after the word, and the word many times', () => {
    // Each body just under the bound past which it is not read (`GATE_READ_MAX_BYTES`).
    const started = Date.now();
    expect(bodyMayWriteGraphql(JSON.stringify({ query: `mutation${' '.repeat(200_000)}x` }), JSON_CT)).toBe(false);
    expect(bodyMayWriteGraphql(JSON.stringify({ query: 'mutation '.repeat(29_000) }), JSON_CT)).toBe(false);
    expect(bodyMayWriteGraphql(JSON.stringify({ query: `mutation #${'#'.repeat(100_000)}` }), JSON_CT)).toBe(false);
    expect(bodyMayWriteGraphql(`mutation${' ,'.repeat(100_000)}`, {})).toBe(false);
    // A comment with no line break after it, at each of many words.
    expect(bodyMayWriteGraphql(JSON.stringify({ query: 'mutation#'.repeat(29_000) }), JSON_CT)).toBe(false);
    expect(bodyMayWriteGraphql('mutation#'.repeat(29_000), {})).toBe(false);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('walks a deeply nested body without a stack', () => {
    // Escaped, so only the walk of the parsed body reads the word; the text as a whole does not.
    const deep = `${'['.repeat(100_000)}{"query":"\\u006dutation{a}"}${']'.repeat(100_000)}`;
    expect(bodyMayWriteGraphql(deep, JSON_CT)).toBe(true);
    expect(bodyMayWriteGraphql(`${'['.repeat(100_000)}{"query":"{a}"}${']'.repeat(100_000)}`, JSON_CT)).toBe(false);
  });
});

describe('urlMayWriteGraphql — a URL a GraphQL server on any path may run as a write', () => {
  it.each([
    ['https://api.x.example/api?query=mutation%7Bx%7D', true],
    ['https://api.x.example/api?x=1;query=mutation%7Bx%7D', true],
    ['https://api.x.example/api?QUERY%5B%5D=mutation%7Bx%7D', true],
    ['https://api.x.example/api?documentId=abc', true],
    ['https://api.x.example/api%3Fquery=mutation%7Bx%7D', true],
    // CONTROL: a read, a search for the word, another key.
    ['https://api.x.example/api?query=%7Bx%7D', false],
    ['https://api.x.example/api?query=mutation', false],
    ['https://api.x.example/api?q=mutation%7Bx%7D', false],
  ] as const)('%s → %s', (url, want) => {
    expect(urlMayWriteGraphql(url)).toBe(want);
  });
});

describe('graphqlUrlWrites', () => {
  it.each([
    ['https://h.example/graphql?query=mutation%7Ba%7D', true],
    ['https://h.example/graphql?query=%7Ba%7D&query=subscription%7Bb%7D', true],
    ['https://h.example/graphql?query=%7Ba%7D', false],
    ['https://h.example/graphql?q=mutation', false],
    // `;` as a separator (Rack before 3, older `parse_qs`): the second pair is `query`.
    ['https://h.example/graphql?x=1;query=mutation%7Ba%7D', true],
    ['https://h.example/graphql?x=1;query=%7Ba%7D', false],
    // `%uXXXX` (IIS/System.Web) in the value and in the key.
    ['https://h.example/graphql?query=%u006Dutation%7Ba%7D', true],
    ['https://h.example/graphql?%u0071uery=mutation%7Ba%7D', true],
    ['https://h.example/graphql?query=%u007Ba%7D', false],
    // A lone surrogate decodes to nothing that names an operation, and does not throw.
    ['https://h.example/graphql?query=%uD800%7Ba%7D', false],
    // The key as servers name it: leading spaces and `[]` (PHP), any case (ASP.NET).
    ['https://wp.example/?graphql&+query=mutation%7Ba%7D', true],
    ['https://wp.example/?graphql&%20query=mutation%7Ba%7D', true],
    ['https://h.example/graphql?QUERY=mutation%7Ba%7D', true],
    ['https://h.example/graphql?query%5B%5D=mutation%7Ba%7D', true],
    ['https://h.example/graphql?query%5Bq%5D=mutation%7Ba%7D', true],
    ['https://h.example/graphql?query%00x=mutation%7Ba%7D', true],
    ['https://h.example/graphql?query%5B%0A%5D=mutation%7Ba%7D', true],
    ['https://h.example/graphql?queryx=mutation%7Ba%7D', false],
    ['https://h.example/graphql?x+query=mutation%7Ba%7D', false],
  ] as const)('%s → %s', (url, want) => {
    expect(graphqlUrlWrites(url)).toBe(want);
  });
});

describe('isGraphqlEndpoint — the query key read every way a server may', () => {
  it.each([
    ['https://wp.example/?x=1;graphql', true],
    ['https://wp.example/?%u0067raphql', true],
    ['https://wp.example/?x=1;graphqlx', false],
    ['https://wp.example/?%u0067raphqlx', false],
    // The key as PHP and ASP.NET name it: leading space, any case, `[...]` suffix.
    ['https://wp.example/?+graphql', true],
    ['https://wp.example/?GRAPHQL', true],
    ['https://wp.example/?graphql%5B%5D', true],
    ['https://wp.example/?graphql%00x', true],
    ['https://wp.example/?x+graphql', false],
  ] as const)('%s → %s', (url, want) => {
    expect(isGraphqlEndpoint(url)).toBe(want);
  });
});

// The question shows a body through the store's own mask, and the refusals compare masked with
// unmasked. A secret shorter than the mask's floor (16) is masked without any of its characters,
// and the mask still differs from it, so an encoded one is still refused.
describe('a short secret through the store\'s own mask', () => {
  const enc = (t: string) => [...t].map((c) => `%${c.charCodeAt(0).toString(16).padStart(2, '0')}`).join('');
  const pin = ['pin', '9876'].join('-');
  afterEach(() => { delete process.env['LYNOX_SECRET_SHORT_PIN']; });

  it('is refused when encoded in a JSON string, and masked whole when plain', () => {
    process.env['LYNOX_SECRET_SHORT_PIN'] = pin;
    const store = new SecretStore();
    for (const mask of [(t: string) => store.maskSecrets(t), (t: string) => store.maskAll(t)]) {
      expect(bodyForQuestion(JSON.stringify({ a: enc(pin) }), mask)).toEqual({ unshowable: 'escaped-secret' });
      expect(bodyForQuestion(JSON.stringify({ a: pin }), mask)).toEqual({ text: '{\n  "a": "***"\n}', escapedSecret: false });
    }
  });
});

// The question reads a part (path, query, body) in every way a server may decode
// it, and masks each reading. A part whose readings would cost more than the budget is not read on:
// it counts as unreadable, the question does not show it, and a hidden secret is assumed.
describe('a part too costly to read every way', () => {
  const plain = (t: string): string => t;
  /** Built to be slow: each piece has escapes of every kind a server reads, so its readings differ. */
  const slowPiece = (i: number): string => `p%u0025${i % 90 + 10}%E9%80%2541%u0041`;
  const slowPath = `https://h.example/${Array.from({ length: 1000 }, (_, i) => slowPiece(i)).join('/')}`;
  const slowForm = Array.from({ length: 1000 }, (_, i) => `f${i}=v%u0025${i % 90 + 10}%E9%2541+y`).join('&');
  /** A German product text sent as a form, 30 KB: many escapes, all of one kind. */
  const de = 'Unser Produkt für die Küche: grösser, schöner, günstiger. Lieferung nach Zürich & Basel – inkl. Mwst. ';
  const germanForm = Array.from({ length: 200 }, (_, i) => `f${i}=${encodeURIComponent(de).replace(/%20/g, '+')}`).join('&');

  it('shows a German product form of 30 KB as before', () => {
    const shown = bodyForQuestion(germanForm, plain, 'application/x-www-form-urlencoded');
    expect('text' in shown && shown.text.includes('Küche')).toBe(true);
    expect(queryForQuestion(`?${germanForm}`, plain).unreadable).toBeUndefined();
    expect(bodyFieldNames(germanForm, plain)).toMatch(/^fields "f0"/);
  });

  it('does not show a body built to be slow, and counts it as unreadable', () => {
    expect(bodyForQuestion(slowForm, plain, 'application/x-www-form-urlencoded')).toEqual({ unshowable: 'unreadable' });
    // The names are read only for the first twelve fields: many slow fields cost them little.
    expect(bodyFieldNames(slowForm, plain)).toMatch(/^fields "f0"/);
    // Fields whose names are built to be slow are named by the body's size.
    const slowName = [1, 2, 3].map((k) => `${Array.from({ length: 2400 }, (_, i) => slowPiece(i + k)).join('')}=1`).join('&');
    expect(bodyFieldNames(slowName, plain)).toBe(`body of ${new TextEncoder().encode(slowName).byteLength} bytes`);
  });

  it('does not show a query built to be slow, and counts it as hiding a secret', () => {
    expect(queryForQuestion(`?${slowForm}`, plain)).toEqual({ text: '', secret: true, escaped: true, unreadable: true });
  });

  it('does not show a path built to be slow, and counts it as holding a secret', () => {
    expect(pathReadable(slowPath, plain)).toBe(false);
    expect(pathForQuestion(slowPath, plain)).toBe('(not shown: too many encoded characters to check for a stored secret)');
    expect(pathHoldsSecret(slowPath, plain)).toBe(true);
    // A short path with the same escapes is read as before.
    const short = `https://h.example/${slowPiece(1)}`;
    expect(pathReadable(short, plain)).toBe(true);
    expect(pathHoldsSecret(short, plain)).toBe(false);
  });

  it('counts a URL built to be slow as GraphQL with a query string in its URL-only checks', () => {
    // An escape that does not decode makes the path's routing unknown, so it is read every way.
    expect(isGraphqlEndpoint(`${slowPath}/%zz`)).toBe(true);
    expect(isGraphqlEndpoint('https://h.example/a%zz/b')).toBe(false);
    // Near the longest URL a request may have, one reading of the whole path is past the budget.
    const longest = `https://h.example/${Array.from({ length: 2400 }, (_, i) => slowPiece(i)).join('/')}`;
    expect(longest.length).toBeLessThanOrEqual(URL_MAX_BYTES);
    expect(urlQueryStrings(longest)).toEqual(['', '(unread)']);
    expect(graphqlUrlWrites(longest)).toBe(true);
    expect(urlQueryStrings('https://h.example/a%2541')).toEqual(['']);
    expect(graphqlUrlWrites(slowPath)).toBe(false);
  });

  it('refuses an override behind a path too costly to read for queries', () => {
    const slowPrefix = `https://h.example/${Array.from({ length: 2400 }, (_, i) => slowPiece(i)).join('/')}`;
    const hidden = `${slowPrefix}/x%3F_method=DELETE`;
    expect(hidden.length).toBeLessThanOrEqual(URL_MAX_BYTES);
    expect(urlQueryStrings(hidden)).toContain('(unread)');
    // Neither a read nor a write passes as sent: the override cannot be ruled out.
    expect(effectiveWriteMethod('GET', {}, hidden)).toBeNull();
    expect(effectiveWriteMethod('POST', {}, hidden)).toBeNull();
    expect(writeMethodsNamed('POST', {}, hidden)).toEqual(['POST']);
    // The reason is named on its own, and only for a method that is one: any other value keeps
    // the text that does not repeat it.
    expect(overrideUnreadInPath('GET', hidden)).toBe(true);
    // Any field may hide in such a query string, so a write to a path of the field table counts.
    const order = `${slowPrefix}/wp-json/wc/v3/orders/5`;
    expect(urlQueryStrings(order)).toContain('(unread)');
    expect(isOutboundEffectFieldWrite(order, 'PUT', '{"customer_note":"x"}')).toBe(true);
    expect(isOutboundEffectFieldWrite('https://h.example/wp-json/wc/v3/orders/5', 'PUT', '{"customer_note":"x"}', { 'Content-Type': 'application/json' })).toBe(false);
    expect(overrideUnreadInPath('nope', hidden)).toBe(false);
    expect(overrideUnreadInPath('GET', 'https://h.example/x%3F_method=DELETE')).toBe(false);
    // The same override behind a short path is read and gated as the DELETE it names.
    expect(effectiveWriteMethod('POST', {}, 'https://h.example/x%3F_method=DELETE')).toBe('DELETE');
    // A watch or feed address with such a path is read as a write too, so it is refused.
    expect(readAddressWrites(hidden)).toBe(true);
    expect(readAddressWrites('https://h.example/x%3Fpage=2')).toBe(false);
    // Nor does a contract grant a write to such a URL: its query may name a GraphQL mutation.
    expect(urlMayWriteGraphql(hidden)).toBe(true);
    expect(urlMayWriteGraphql('https://h.example/x%3Fpage=2')).toBe(false);
  });

  it('counts a body over the bound as one a GraphQL server may run as a write, unread', () => {
    const sized = (bytes: number): string => `{"a":"${'x'.repeat(bytes - 8)}"}`;
    expect(sentBytes(sized(GATE_READ_MAX_BYTES))).toBe(GATE_READ_MAX_BYTES);
    expect(bodyMayWriteGraphql(sized(GATE_READ_MAX_BYTES), { 'Content-Type': 'application/json' })).toBe(false);
    expect(bodyMayWriteGraphql(sized(GATE_READ_MAX_BYTES + 1), { 'Content-Type': 'application/json' })).toBe(true);
    // Counted in bytes: a body of fewer characters than the bound, past it in UTF-8.
    const umlauts = `{"a":"${'ü'.repeat(GATE_READ_MAX_BYTES / 2)}"}`;
    expect(umlauts.length).toBeLessThan(GATE_READ_MAX_BYTES);
    expect(bodyMayWriteGraphql(umlauts, { 'Content-Type': 'application/json' })).toBe(true);
  });

  it('gives each part its own budget: a slow path leaves the body readable', () => {
    expect(pathReadable(slowPath, plain)).toBe(false);
    expect('text' in bodyForQuestion('{"a":"b"}', plain, 'application/json')).toBe(true);
  });
});

// A header name longer than a line is shown is refused before it is read.
describe('a header name longer than the question shows', () => {
  it('is refused unread and not named', () => {
    const name = `x-${'%u0041'.repeat(40)}`;
    expect(name.length).toBeGreaterThan(SHOWN_HEADER_MAX_CHARS);
    expect(headersForQuestion({ [name]: 'v' }, (t) => t, () => 'show')).toEqual({ unshowable: { reason: 'name-too-long', length: name.length } });
    const atBound = `x-${'a'.repeat(SHOWN_HEADER_MAX_CHARS - 2)}`;
    expect(headersForQuestion({ [atBound]: 'v' }, (t) => t, () => 'show')).toEqual({ unshowable: { reason: 'too-long', name: atBound, length: atBound.length + 3 } });
  });
});

// Each header is bounded on its own, their number is not: all of them are read under one budget
// (READING_BUDGET_CHARS, 600 000). A plain ASCII text has one reading, which costs its length and
// 64 more; a header is read twice, its name and its masked value. 2000 headers with a name of 10
// and a value of 162 characters cost 2000 × (10 + 64 + 162 + 64) = 600 000: exactly the budget.
describe('the headers of a write, read together under one budget', () => {
  const many = (extra: number): Record<string, string> => Object.fromEntries(
    Array.from({ length: 2000 }, (_, i) => [`x-hdr-${String(i).padStart(4, '0')}`, 'v'.repeat(162 + (i === 0 ? extra : 0))]));

  it('reads them at the budget, and counts them unreadable one character past it', () => {
    const at = headersForQuestion(many(0), (t) => t, () => 'show');
    expect('lines' in at && at.lines.length).toBe(2000);
    const past = headersForQuestion(many(1), (t) => t, () => 'show');
    expect('unshowable' in past && past.unshowable).toEqual({ reason: 'unreadable' });
  });

  // A refusal of one header comes before the budget runs out, and is kept as it is.
  it('names a header that holds a secret in an encoded form, though the budget would run out after it', () => {
    const headers = { 'x-a': '%73ecret', ...many(1) };
    expect(headersForQuestion(headers, (t) => t.replaceAll('secret', '***'), () => 'show')).toEqual({ unshowable: { reason: 'escaped-secret', name: 'x-a' } });
  });

  // JSON text in a header value is read on the budget of its own (2 M), and all headers of one
  // question share it: one such header fits it alone, many together do not, while the same
  // number of plain values of the same length stays well inside the reading budget (600 K).
  describe('with JSON text in their values', () => {
    const piece = '%2541%u0041%E9%2525%41+';
    // The escapes are written as JSON escapes: only reading the JSON text in the value finds them.
    const json = (i: number): string => `["${`t${i}${piece.repeat(2)}`.replace(/%/g, '\\u0025')}"]`;
    const headers = (n: number, value: (i: number) => string): Record<string, string> =>
      Object.fromEntries(Array.from({ length: n }, (_, i) => [`x-h-${String(i).padStart(4, '0')}`, value(i)]));

    it('reads one such header, and many of them together past that budget count as holding a secret', () => {
      const one = headersForQuestion(headers(1, json), (t) => t, () => 'show');
      expect('lines' in one && one.lines.length).toBe(1);
      const some = headersForQuestion(headers(400, json), (t) => t, () => 'show');
      expect('lines' in some && some.lines.length).toBe(400);
      const many = headersForQuestion(headers(800, json), (t) => t, () => 'show');
      expect('unshowable' in many && many.unshowable.reason).toBe('escaped-secret');
      // Control: as many plain values, each as long, are read: the reading budget is not what ran out.
      const plainValues = headersForQuestion(headers(800, (i) => 'v'.repeat(json(i).length)), (t) => t, () => 'show');
      expect('lines' in plainValues && plainValues.lines.length).toBe(800);
    });
  });
});

// The gate reads one call's body about ten times; the reading is kept by a digest of body and headers.
describe('the body read once per body and headers', () => {
  it('reads the same body under other headers anew', () => {
    // The same body, first sent compressed (unreadable), then plain: each read on its own.
    const body = '{"a":886}';
    expect(effectiveWriteMethod('POST', { 'content-type': 'application/json', 'content-encoding': 'gzip' }, U, body)).toBe('DELETE');
    expect(effectiveWriteMethod('POST', { 'content-type': 'application/json' }, U, body)).toBe('POST');
    expect(effectiveWriteMethod('POST', { 'content-type': 'application/json', 'content-encoding': 'gzip' }, U, body)).toBe('DELETE');
  });
});

describe('readAddressWrites', () => {
  it('reads a method override or a GraphQL mutation as a write, and nothing else', () => {
    expect(readAddressWrites('https://h.example/items/5?_method=DELETE')).toBe(true);
    expect(readAddressWrites('https://h.example/items/5?_method=FROB')).toBe(true);
    expect(readAddressWrites('https://h.example/graphql?query=mutation%7BdeleteAll%7D')).toBe(true);
    expect(readAddressWrites('https://h.example/graphql?query=%7Bitems%7Bid%7D%7D')).toBe(false);
    expect(readAddressWrites('https://h.example/items?page=2;size=10')).toBe(false);
    // An address that does not parse is no write: it fails when it is fetched, under its own error.
    expect(readAddressWrites('h.example/page')).toBe(false);
  });
});

// A value that is JSON text, as a server that parses it reads it: a string in it is the
// value it unescapes, so a secret written there with an escape (`s…`) is one the mask
// did not see in the text. Each form has a control with the secret written plainly.
describe('a secret inside JSON text inside a value', () => {
  const STORED = 'hunter2secret';
  const mask = (t: string) => t.replaceAll(STORED, `***${STORED.slice(-4)}`);
  const escaped = `{"token":"\\u0068${STORED.slice(1)}"}`;
  const plainInner = JSON.stringify({ token: STORED });
  const wrap = (inner: string) => JSON.stringify({ wrap: inner });
  const FORM = 'application/x-www-form-urlencoded';

  it('the escape is what a parse reads as the secret', () => {
    expect((JSON.parse(escaped) as { token: string }).token).toBe(STORED);
    expect(mask(escaped)).toBe(escaped);
  });

  it('a JSON body whose string is JSON text with the secret escaped is not shown; written plainly it is masked', () => {
    expect(bodyForQuestion(JSON.stringify({ value: escaped }), mask)).toEqual({ unshowable: 'escaped-secret' });
    const plain = bodyForQuestion(JSON.stringify({ value: STORED }), mask);
    expect(plain).toEqual({ text: '{\n  "value": "***cret"\n}', escapedSecret: false });
    const inner = bodyForQuestion(JSON.stringify({ value: plainInner }), mask);
    expect(inner).toEqual({ text: '{\n  "value": "{\\"token\\":\\"***cret\\"}"\n}', escapedSecret: false });
  });

  it('as a key of the JSON text too', () => {
    expect(bodyForQuestion(JSON.stringify({ value: `{"\\u0068${STORED.slice(1)}":1}` }), mask)).toEqual({ unshowable: 'escaped-secret' });
  });

  it('as a top-level JSON string, and inside an array', () => {
    expect(bodyForQuestion(JSON.stringify({ value: `"\\u0068${STORED.slice(1)}"` }), mask)).toEqual({ unshowable: 'escaped-secret' });
    expect(bodyForQuestion(JSON.stringify({ value: `[1,["\\u0068${STORED.slice(1)}"]]` }), mask)).toEqual({ unshowable: 'escaped-secret' });
  });

  it('in a non-canonical JSON body, where each literal is read on its own', () => {
    expect(bodyForQuestion(`{"value":${JSON.stringify(escaped)},"n":1.0}`, mask)).toEqual({ unshowable: 'escaped-secret' });
    expect(bodyForQuestion(`{"value":${JSON.stringify(plainInner)},"n":1.0}`, mask)).toEqual({ text: '{"value":"{\\"token\\":\\"***cret\\"}","n":1.0}', escapedSecret: false });
  });

  it('a second and a third level of JSON text are read too', () => {
    expect(bodyForQuestion(JSON.stringify({ value: wrap(escaped) }), mask)).toEqual({ unshowable: 'escaped-secret' });
    expect(bodyForQuestion(JSON.stringify({ value: wrap(wrap(escaped)) }), mask)).toEqual({ unshowable: 'escaped-secret' });
    // Control: the same nesting with no secret is shown.
    expect('text' in bodyForQuestion(JSON.stringify({ value: wrap(wrap('{"a":"b"}')) }), mask)).toBe(true);
  });

  it('JSON text nested deeper than it is read is not shown, with no secret in it', () => {
    expect(bodyForQuestion(JSON.stringify({ value: wrap(wrap(wrap('{"a":"b"}'))) }), mask)).toEqual({ unshowable: 'escaped-secret' });
  });

  it('JSON text whose strings, read, add up past the budget is not shown, with no secret in it', () => {
    // A value this large is past the reading budget of its part (600 K) before its JSON text is
    // read: about 400 KB is shown, about 800 KB is not shown and counts as unreadable.
    const many = (n: number) => JSON.stringify(Array.from({ length: n }, (_, i) => `${'x'.repeat(1000)}${i}`));
    expect('text' in bodyForQuestion(JSON.stringify({ value: many(400) }), mask)).toBe(true);
    expect(bodyForQuestion(JSON.stringify({ value: many(800) }), mask)).toEqual({ unshowable: 'unreadable' });
  });

  // JSON text is read on a budget of its own (2 M), shared by every value of one part; its readings
  // do not count against the part's reading budget. A string whose readings are many spends it
  // well below 600 K of text.
  describe('JSON text read past its own budget', () => {
    const piece = '%2541%u0041%E9%2525%41+';
    // The escapes are written as JSON escapes, so the body itself holds no `%`: only reading the
    // JSON text inside the value finds them.
    const inner = (k: number, tag: string): string => `[${Array.from({ length: k }, (_, i) => `"${`${tag}${i}${piece.repeat(30)}`.replace(/%/g, '\\u0025')}"`).join(',')}]`;

    it('is not shown and counts as holding a secret, below the reading budget of the part', () => {
      const body = JSON.stringify({ value: inner(160, 'a') });
      expect(body.length).toBeLessThan(300_000);
      expect(bodyForQuestion(body, mask)).toEqual({ unshowable: 'escaped-secret' });
      // Control: fewer such strings are read and shown.
      expect('text' in bodyForQuestion(JSON.stringify({ value: inner(80, 'a') }), mask)).toBe(true);
    });

    it('is one budget for the whole part: two values that each fit it alone do not fit it together', () => {
      expect('text' in bodyForQuestion(JSON.stringify({ a: inner(80, 'a') }), mask)).toBe(true);
      expect(bodyForQuestion(JSON.stringify({ a: inner(80, 'a'), b: inner(80, 'b') }), mask)).toEqual({ unshowable: 'escaped-secret' });
    });
  });

  it('JSON text with many short strings and no secret is shown, not counted as unread', () => {
    const many = JSON.stringify(Array.from({ length: 8000 }, (_, i) => `v${i}`));
    expect('text' in bodyForQuestion(JSON.stringify({ value: many }), mask)).toBe(true);
  });

  it('a wide array in JSON text with no secret is shown, without running out of stack', () => {
    const wide = `[${Array(200_000).fill('1').join(',')}]`;
    expect(() => bodyForQuestion(JSON.stringify({ value: wide }), mask)).not.toThrow();
    expect('text' in bodyForQuestion(JSON.stringify({ value: wide }), mask)).toBe(true);
  });

  it('the first of two equal keys in JSON text is read too, which a parse drops and a server may keep', () => {
    const dup = `{"a":"\\u0068${STORED.slice(1)}","a":"x"}`;
    expect((JSON.parse(dup) as { a: string }).a).toBe('x');
    expect(bodyForQuestion(JSON.stringify({ value: dup }), mask)).toEqual({ unshowable: 'escaped-secret' });
    expect(bodyForQuestion(`value=${encodeURIComponent(dup)}`, mask, FORM)).toEqual({ text: 'value = ***', escapedSecret: true });
  });

  it('JSON text in a form inside a decoded form value is read', () => {
    expect(bodyForQuestion(`p=${encodeURIComponent(`b=${escaped}`)}`, mask, FORM)).toEqual({ text: 'p = ***', escapedSecret: true });
    expect(bodyForQuestion(`p=b%3D${encodeURIComponent(encodeURIComponent(escaped))}`, mask, FORM)).toEqual({ text: 'p = ***', escapedSecret: true });
    expect(bodyForQuestion(`p=${encodeURIComponent(`b=${plainInner}`)}`, mask, FORM)).toEqual({ text: 'p = b={"token":"***cret"}', escapedSecret: false });
    // A name with brackets, as many frameworks write a nested field.
    expect(bodyForQuestion(`p=${encodeURIComponent(`meta[value]=${escaped}`)}`, mask, FORM)).toEqual({ text: 'p = ***', escapedSecret: true });
  });

  it('one JSON document per line, and a multipart part, are read line by line', () => {
    expect(bodyForQuestion(`{"a":1}\n${escaped}`, mask, 'application/x-ndjson')).toEqual({ unshowable: 'escaped-secret' });
    const part = (inner: string) => `--b\r\nContent-Type: application/json\r\n\r\n${inner}\r\n--b--`;
    expect(bodyForQuestion(part(escaped), mask, 'multipart/form-data; boundary=b')).toEqual({ unshowable: 'escaped-secret' });
    expect('text' in bodyForQuestion(part(plainInner), mask, 'multipart/form-data; boundary=b')).toBe(true);
  });

  it('JSON text after a byte order mark is read', () => {
    expect(bodyForQuestion(`value=%EF%BB%BF${encodeURIComponent(escaped)}`, mask, FORM)).toEqual({ text: 'value = ***', escapedSecret: true });
    expect(bodyForQuestion(`\uFEFF${escaped}`, mask, 'application/json')).toEqual({ unshowable: 'escaped-secret' });
  });

  it('JSON text percent-encoded in a form body: the value is starred and the body counts as sending the secret', () => {
    const shown = bodyForQuestion(`value=${encodeURIComponent(escaped)}&n=1`, mask, FORM);
    expect(shown).toEqual({ text: 'value = ***\nn = 1', escapedSecret: true });
    // As the name of a pair too.
    const named = bodyForQuestion(`${encodeURIComponent(escaped)}=1`, mask, FORM);
    expect(named).toEqual({ text: '*** = 1', escapedSecret: true });
    // Control: written plainly, the value is masked and shown.
    expect(bodyForQuestion(`value=${encodeURIComponent(plainInner)}`, mask, FORM)).toEqual({ text: 'value = {"token":"***cret"}', escapedSecret: false });
  });

  it('JSON text percent-encoded as a form value, with a `&` inside one of its strings, is read whole: as text it is not shown, in a form the body counts as sending the secret', () => {
    // Decoded first, the `&` would cut the JSON text in two; read from the value side of the pair, split before it is decoded, it parses.
    const withAmp = `{"a":"p&q","token":"\\u0068${STORED.slice(1)}"}`;
    expect(bodyForQuestion(`value=${encodeURIComponent(withAmp)}`, mask, 'text/plain')).toEqual({ unshowable: 'escaped-secret' });
    expect(bodyForQuestion(`value=${encodeURIComponent(withAmp)}&n=1`, mask, FORM)).toEqual({ text: 'value = ***\nn = 1', escapedSecret: true });
  });

  it('JSON text as a form value in a body sent as text, unencoded or encoded, is not shown', () => {
    expect(bodyForQuestion(`value=${escaped}`, mask, 'text/plain')).toEqual({ unshowable: 'escaped-secret' });
    expect(bodyForQuestion(`value=${encodeURIComponent(escaped)}`, mask, 'text/plain')).toEqual({ unshowable: 'escaped-secret' });
    expect(bodyForQuestion(`value=${plainInner}`, mask, 'text/plain')).toEqual({ text: 'value={"token":"***cret"}', escapedSecret: false });
  });

  it('JSON text in a query value is starred and the query counts as sending the secret', () => {
    expect(queryForQuestion(`?value=${encodeURIComponent(escaped)}`, mask)).toEqual({ text: 'value = ***', secret: true, escaped: true });
    expect(queryForQuestion(`?value=${encodeURIComponent(plainInner)}`, mask)).toEqual({ text: 'value = {"token":"***cret"}', secret: true, escaped: false });
  });

  it('JSON text in a header value is not shown', () => {
    expect(headersForQuestion({ 'X-Meta': escaped }, mask, () => 'show')).toEqual({ unshowable: { reason: 'escaped-secret', name: 'X-Meta' } });
    expect(headersForQuestion({ 'X-Meta': plainInner }, mask, () => 'show')).toMatchObject({ lines: ['X-Meta: {"token":"***cret"}'] });
  });

  it('JSON text in a path segment is starred, and the path counts as holding the secret', () => {
    const url = `https://h.example/a/${encodeURIComponent(escaped)}`;
    expect(pathForQuestion(url, mask)).toBe('/a/***');
    expect(pathHoldsSecret(url, mask)).toBe(true);
    expect(pathHoldsSecret(`https://h.example/a/${encodeURIComponent('{"a":"b"}')}`, mask)).toBe(false);
  });

  // JSON text a server's parser reads and `JSON.parse` does not: the literals are read on their
  // own. Each form, with the secret escaped, is not shown; written plainly it is masked.
  describe('JSON text a lenient parser reads', () => {
    const esc = `"\\u0068${STORED.slice(1)}"`;
    const lenient = [
      ['NaN', `{"a":NaN,"token":${esc}}`, `{"a":NaN,"token":"${STORED}"}`],
      ['Infinity', `[-Infinity,${esc}]`, `[-Infinity,"${STORED}"]`],
      ['a comma at the end', `{"token":${esc},}`, `{"token":"${STORED}",}`],
      ['text after the value', `{"token":${esc}} x`, `{"token":"${STORED}"} x`],
    ] as const;

    // A `&` in a string of the JSON text cuts it once the whole body is decoded; the escaped literal is still read.
    const withAmp = `{"a":"p&q","token":${esc}}`;
    const plainAmp = `{"a":"p&q","token":"${STORED}"}`;

    it('a form inside a decoded form value, its JSON text carrying a `&` in a string: not shown as text, starred in a form', () => {
      const nested = (json: string) => `p=${encodeURIComponent(`b=${encodeURIComponent(json)}`)}`;
      expect(bodyForQuestion(nested(withAmp), mask, 'text/plain')).toEqual({ unshowable: 'escaped-secret' });
      expect(bodyForQuestion(nested(withAmp), mask, FORM)).toEqual({ text: 'p = ***', escapedSecret: true });
      // Control: written plainly, nothing counts as an escaped secret.
      expect(bodyForQuestion(nested(plainAmp), mask, FORM)).toMatchObject({ escapedSecret: false });
    });

    it('`;` between pairs, with a `&` in a string of the JSON text: not shown as text, starred in a form', () => {
      const semi = (json: string) => `a=1;value=${encodeURIComponent(json)}`;
      expect(bodyForQuestion(semi(withAmp), mask, 'text/plain')).toEqual({ unshowable: 'escaped-secret' });
      expect(bodyForQuestion(semi(withAmp), mask, FORM)).toEqual({ text: 'a = ***', escapedSecret: true });
      // Control: written plainly, nothing counts as an escaped secret.
      expect(bodyForQuestion(semi(plainAmp), mask, FORM)).toMatchObject({ escapedSecret: false });
    });

    it.each(lenient)('with %s, as a JSON body and inside a JSON value', (_f, hidden, plain) => {
      expect(bodyForQuestion(hidden, mask, 'application/json')).toEqual({ unshowable: 'escaped-secret' });
      expect(bodyForQuestion(JSON.stringify({ v: hidden }), mask)).toEqual({ unshowable: 'escaped-secret' });
      const shown = bodyForQuestion(plain, mask, 'application/json');
      expect('text' in shown && shown.text).toContain('***cret');
      expect(JSON.stringify(shown)).not.toContain(STORED);
    });

    it.each(lenient)('with %s, in a form, a query, a header and a path', (_f, hidden, plain) => {
      expect(bodyForQuestion(`v=${encodeURIComponent(hidden)}`, mask, FORM)).toEqual({ text: 'v = ***', escapedSecret: true });
      expect(queryForQuestion(`?v=${encodeURIComponent(hidden)}`, mask)).toEqual({ text: 'v = ***', secret: true, escaped: true });
      expect(headersForQuestion({ 'X-Meta': hidden }, mask, () => 'show')).toEqual({ unshowable: { reason: 'escaped-secret', name: 'X-Meta' } });
      expect(pathHoldsSecret(`https://h.example/a/${encodeURIComponent(hidden)}`, mask)).toBe(true);
      expect(pathForQuestion(`https://h.example/a/${encodeURIComponent(hidden)}`, mask)).toBe('/a/***');
      // Control: written plainly it is masked where it is shown.
      expect(bodyForQuestion(`v=${encodeURIComponent(plain)}`, mask, FORM)).toEqual({ text: `v = ${plain.replace(STORED, '***cret')}`, escapedSecret: false });
      expect(headersForQuestion({ 'X-Meta': plain }, mask, () => 'show')).toMatchObject({ lines: [`X-Meta: ${plain.replace(STORED, '***cret')}`] });
    });

    it('JSON text over several lines, in a multipart part and in a text body', () => {
      const pretty = (token: string) => JSON.stringify({ token }, null, 2);
      const part = (inner: string, eol: string) => `--b${eol}Content-Type: application/json${eol}${eol}${inner.replaceAll('\n', eol)}${eol}--b--`;
      for (const eol of ['\r\n', '\n']) {
        expect(bodyForQuestion(part(pretty('\\u0068' + STORED.slice(1)).replaceAll('\\\\', '\\'), eol), mask, 'multipart/form-data; boundary=b')).toEqual({ unshowable: 'escaped-secret' });
        const shown = bodyForQuestion(part(pretty(STORED), eol), mask, 'multipart/form-data; boundary=b');
        expect('text' in shown && shown.text).toContain('***cret');
      }
      expect(bodyForQuestion(`note\n{\n  "token": ${esc}\n}`, mask, 'text/plain')).toEqual({ unshowable: 'escaped-secret' });
      // A stray quote on a line before does not pair the quotes wrongly: each line is read on its own.
      expect(bodyForQuestion(`say "hi\n{"token":${esc}}`, mask, 'text/plain')).toEqual({ unshowable: 'escaped-secret' });
      expect(bodyForQuestion(`a=say "hi&b={"token":${esc}}`, mask, 'text/plain')).toEqual({ unshowable: 'escaped-secret' });
    });

    it('wherever its literals sit: after a stray quote, two literals deep, across an encoded &, or percent-encoded inside a literal', () => {
      const comma = `{"token":${esc},}`;
      // A stray quote earlier in the text: the piece after `&` and `=` is read on its own.
      expect(bodyForQuestion(`a=x "y&b=z ${comma}`, mask, 'text/plain')).toEqual({ unshowable: 'escaped-secret' });
      // Lenient JSON text inside a string of JSON text: the literal inside the literal is read.
      expect(headersForQuestion({ 'X-Meta': JSON.stringify({ v: comma }) }, mask, () => 'show')).toEqual({ unshowable: { reason: 'escaped-secret', name: 'X-Meta' } });
      // An encoded `&` inside the JSON text, and a quote in another pair: each side is read before it is decoded.
      expect(bodyForQuestion(`q=%22&v=${encodeURIComponent(`{"a":"x&y","token":${esc},}`)}`, mask, FORM)).toMatchObject({ escapedSecret: true });
      // A literal whose escapes spell a percent-encoding of the secret: its server reading is read.
      expect(headersForQuestion({ 'X-Meta': `{"t":"\\u0025\\u0036\\u0038${STORED.slice(1)}",}` }, mask, () => 'show')).toEqual({ unshowable: { reason: 'escaped-secret', name: 'X-Meta' } });
      // Controls: the same shapes with no secret are shown.
      expect('text' in bodyForQuestion(`a=x "y&b=z {"token":"\\u0061",}`, mask, 'text/plain')).toBe(true);
      expect('lines' in headersForQuestion({ 'X-Meta': JSON.stringify({ v: '{"token":"\\u0061",}' }) }, mask, () => 'show')).toBe(true);
      expect(bodyForQuestion(`q=%22&v=${encodeURIComponent('{"a":"x&y","token":"\\u0061",}')}`, mask, FORM)).toMatchObject({ escapedSecret: false });
    });

    it('a literal with an escape JSON does not know is still read, the way a lenient parser unescapes it', () => {
      const rest = STORED.slice(1);
      const forms = [
        ['an escaped quote', `{"t":"\\u0068${rest}\\'"}`],
        ['a \\x escape', `{"t":"\\x68${rest}"}`],
        ['an octal escape', `{"t":"\\150${rest}"}`],
        ['a \\U escape', `{"t":"\\U00000068${rest}"}`],
        ['a line continuation', `{"t":"hunter\\\n2secret"}`],
      ] as const;
      for (const [, body] of forms) {
        expect(bodyForQuestion(body, mask, 'application/json')).toEqual({ unshowable: 'escaped-secret' });
        expect(bodyForQuestion(`v=${encodeURIComponent(body)}`, mask, FORM)).toEqual({ text: 'v = ***', escapedSecret: true });
      }
      // In a header too, which carries no line break.
      for (const [, body] of forms.slice(0, 4)) {
        expect(headersForQuestion({ 'X-Meta': body }, mask, () => 'show')).toEqual({ unshowable: { reason: 'escaped-secret', name: 'X-Meta' } });
      }
      // Control: the same escapes around no secret are shown.
      expect('text' in bodyForQuestion(`{"t":"\\x61b\\150\\'"}`, mask, 'application/json')).toBe(true);
      // A line continuation before CRLF, and an escaped quote ahead of the secret in a literal.
      expect(bodyForQuestion(`{"t":"hunter\\\r\n2secret",}`, mask, 'text/plain')).toEqual({ unshowable: 'escaped-secret' });
      // A stray quote on one line, then a literal a backslash continues over the next line break.
      expect(bodyForQuestion(`say "hi\n{"t":"hunter\\\n2secret",}`, mask, 'text/plain')).toEqual({ unshowable: 'escaped-secret' });
      expect('text' in bodyForQuestion(`say "hi\n{"t":"hunter\\\n2",}`, mask, 'text/plain')).toBe(true);
      // A raw CR, U+2028 or U+2029 inside a literal behind a stray quote, and a backslash before one.
      for (const brk of ['\r', '\u2028', '\u2029']) {
        expect(bodyForQuestion(`k" v=w "\\u0068${rest}${brk}"`, mask, 'text/plain')).toEqual({ unshowable: 'escaped-secret' });
        expect(headersForQuestion({ 'X-Meta': `k" v=w "\\u0068${rest}${brk}"` }, mask, () => 'show')).toEqual({ unshowable: { reason: 'escaped-secret', name: 'X-Meta' } });
        expect(bodyForQuestion(`{"t":"hunter\\${brk}2secret",}`, mask, 'text/plain')).toEqual({ unshowable: 'escaped-secret' });
        expect('text' in bodyForQuestion(`k" v=w "\\u0061${brk}"`, mask, 'text/plain')).toBe(true);
        expect('text' in bodyForQuestion(`{"t":"hunter\\${brk}2",}`, mask, 'text/plain')).toBe(true);
      }
      // A backslash before CR or U+2028 joins the lines into one literal, yet each line is still read.
      for (const brk of ['\r', '\u2028', '\u2029']) {
        expect(bodyForQuestion(`"x\\${brk}y "\\u0068${rest}"`, mask, 'text/plain')).toEqual({ unshowable: 'escaped-secret' });
      }
      expect(bodyForQuestion(`{"t":"say \\"\\u0068${rest}",}`, mask, 'application/json')).toEqual({ unshowable: 'escaped-secret' });
      expect('text' in bodyForQuestion(`{"t":"hunter\\\r\n2",}`, mask, 'text/plain')).toBe(true);
    });

    it('reads a line of escaped quotes that never closes in time linear in its length', () => {
      // A quote, then escaped quotes to the end: each quote opens a literal no quote closes.
      const run = (n: number) => `"${'\\"'.repeat(n)}`;
      const tail = '%252580+%E9%u0041';
      const time = (text: string) => { const t0 = performance.now(); bodyForQuestion(text, mask, 'text/plain'); return performance.now() - t0; };
      time(`a=${run(1000)}${tail}`);
      const small = time(`a=${run(4_000)}${tail}`);
      const large = time(`a=${run(32_000)}${tail}`);
      // Eight times the text: linear stays well under 64 times the time, quadratic does not.
      expect(large).toBeLessThan(Math.max(small, 20) * 24);
      expect(large).toBeLessThan(3_000);
    });

    // Each form is refused as text, in a header and in a form; the same shape around no secret is shown.
    const refusedEverywhere = (text: string) => {
      expect(bodyForQuestion(text, mask, 'text/plain')).toEqual({ unshowable: 'escaped-secret' });
      expect(headersForQuestion({ 'X-Meta': text }, mask, () => 'show')).toEqual({ unshowable: { reason: 'escaped-secret', name: 'X-Meta' } });
      expect(bodyForQuestion(`v=${encodeURIComponent(text)}`, mask, FORM)).toEqual({ text: 'v = ***', escapedSecret: true });
    };
    const shownEverywhere = (text: string) => {
      expect('text' in bodyForQuestion(text, mask, 'text/plain')).toBe(true);
      expect('lines' in headersForQuestion({ 'X-Meta': text }, mask, () => 'show')).toBe(true);
      expect(bodyForQuestion(`v=${encodeURIComponent(text)}`, mask, FORM)).toMatchObject({ escapedSecret: false });
    };

    it('a single-quoted literal, the way JSON5-style parsers take strings', () => {
      refusedEverywhere(`{'token':'\\u0068${STORED.slice(1)}'}`);
      refusedEverywhere(`{a:1,token:'\\x68${STORED.slice(1)}'}`);
      shownEverywhere(`{'token':'\\u0061'}`);
      shownEverywhere(`{a:1,token:'\\x61'}`);
    });

    it('a stray quote in a comment, or a double quote inside a single-quoted literal, on the same line', () => {
      refusedEverywhere(`/* say " */ {"token":${esc}}`);
      refusedEverywhere(`{"a":1 /* it"s */, "token":${esc}}`);
      refusedEverywhere(`{'a':'say "hi','token':${esc}}`);
      // Stray quotes on both sides, so the passes from the left and from the right both pair them wrongly.
      refusedEverywhere(`/* a"b */ {"token":${esc}} /* c"d */`);
      refusedEverywhere(`{'a':'say "hi','token':${esc},'b':'it"s'}`);
      shownEverywhere(`/* say " */ {"token":"\\u0061"}`);
      shownEverywhere(`{'a':'say "hi','token':"\\u0061"}`);
      shownEverywhere(`/* a"b */ {"token":"\\u0061"} /* c"d */`);
    });

    it('stray double quotes on both sides, two, three or four of them, with no other quote or comment', () => {
      refusedEverywhere(`say "hi {"token":${esc}} bye"`);
      refusedEverywhere(`a "b "c {"token":${esc}} d"`);
      refusedEverywhere(`"x" "y {"token":${esc}} z" "w`);
      shownEverywhere(`say "hi {"token":"\\u0061"} bye"`);
      shownEverywhere(`"x" "y {"token":"\\u0061"} z" "w`);
    });

    it('quotes of another kind inside a literal, a template literal and a YAML scalar over several lines', () => {
      // A single quote inside the double-quoted literal that holds the secret, and one stray before it.
      refusedEverywhere(`x' {"t":"it's \\u0068${STORED.slice(1)}"}`);
      // A double quote inside a single-quoted literal that holds the secret.
      refusedEverywhere(`{'t':'say "\\u0068${STORED.slice(1)}'}`);
      // A template literal and a double-quoted YAML scalar run over a line break with no backslash.
      for (const text of [`v: \`a\n\\u0068${STORED.slice(1)}\``, `t: "a\n  \\u0068${STORED.slice(1)}"`]) {
        expect(bodyForQuestion(text, mask, 'text/plain')).toEqual({ unshowable: 'escaped-secret' });
        expect(bodyForQuestion(`v=${encodeURIComponent(text)}`, mask, FORM)).toEqual({ text: 'v = ***', escapedSecret: true });
      }
      shownEverywhere(`x' {"t":"it's \\u0061"}`);
      expect('text' in bodyForQuestion(`t: "a\n  \\u0061"`, mask, 'text/plain')).toBe(true);
    });

    it('a quote a backslash escapes ends no literal, and one behind an escaped backslash does', () => {
      // The stored value holds a quote: written escaped inside the literal, it does not end it.
      const quoted = 'hun"ter2secret';
      const masked = (t: string) => t.replaceAll(quoted, '***cret').replaceAll(STORED, '***cret');
      expect(bodyForQuestion(`x "y {"t":"\\u0068un\\"ter2secret"} z"`, masked, 'text/plain')).toEqual({ unshowable: 'escaped-secret' });
      // An escaped backslash right before the closing quote: the quote still ends the literal.
      expect(bodyForQuestion(`x "y {"t":"\\u0068${STORED.slice(1)}\\\\"} z"`, masked, 'text/plain')).toEqual({ unshowable: 'escaped-secret' });
      // The same with no quote of its kind after it, so only that quote can close the literal.
      expect(bodyForQuestion(`{'t':"\\u0068${STORED.slice(1)}\\\\"}`, masked, 'text/plain')).toEqual({ unshowable: 'escaped-secret' });
      // Controls: the same shapes around no secret are shown.
      expect('text' in bodyForQuestion(`x "y {"t":"\\u0061un\\"ter"} z"`, masked, 'text/plain')).toBe(true);
      expect('text' in bodyForQuestion(`x "y {"t":"\\u0061\\\\"} z"`, masked, 'text/plain')).toBe(true);
      expect('text' in bodyForQuestion(`{'t':"\\u0061\\\\"}`, masked, 'text/plain')).toBe(true);
    });

    it('a literal read for one question is read again for the next, whose secret differs', () => {
      const text = `x "y {"t":"\\u0068${STORED.slice(1)}"} z"`;
      const other = (t: string) => t.replaceAll('zz-other-secret', '***');
      for (let round = 0; round < 2; round++) {
        expect('text' in bodyForQuestion(text, other, 'text/plain')).toBe(true);
        expect(bodyForQuestion(text, mask, 'text/plain')).toEqual({ unshowable: 'escaped-secret' });
        expect(headersForQuestion({ 'X-Meta': text }, mask, () => 'show')).toEqual({ unshowable: { reason: 'escaped-secret', name: 'X-Meta' } });
      }
    });

    it('a literal read deep inside another is read again where it stands less deep, written alike or differently', () => {
      const held = (inner: string) => {
        const literal = JSON.stringify(`"${inner}"`);
        // The same value written with another escape: a different literal, the same value.
        const otherWay = literal.replace('\\"', '\\u0022');
        const deep = `x ${JSON.stringify(JSON.stringify(literal))}`;
        return [`${deep}\nkey: ${literal}`, `${deep}\nkey: ${otherWay}`, `${deep} y ${literal}`];
      };
      for (const text of held(`\\u0068${STORED.slice(1)}`)) {
        expect(bodyForQuestion(text, mask, 'text/plain')).toEqual({ unshowable: 'escaped-secret' });
        expect(headersForQuestion({ 'X-Meta': text }, mask, () => 'show')).toEqual({ unshowable: { reason: 'escaped-secret', name: 'X-Meta' } });
      }
      // Control: the same shapes around no secret are shown.
      for (const text of held('\\u0061bc')) {
        expect('text' in bodyForQuestion(text, mask, 'text/plain')).toBe(true);
        expect('lines' in headersForQuestion({ 'X-Meta': text }, mask, () => 'show')).toBe(true);
      }
    });

    it('a stored value that holds `&` or `=`, behind a stray quote', () => {
      for (const stored of ['hunt&er2secret', 'hunt=er2secret']) {
        const masked = (t: string) => t.replaceAll(stored, '***cret');
        const text = `x "y {"t":"\\u0068${stored.slice(1)}"}`;
        expect(bodyForQuestion(text, masked, 'text/plain')).toEqual({ unshowable: 'escaped-secret' });
        expect(headersForQuestion({ 'X-Meta': text }, masked, () => 'show')).toEqual({ unshowable: { reason: 'escaped-secret', name: 'X-Meta' } });
        expect(bodyForQuestion(`v=${encodeURIComponent(text)}`, masked, FORM)).toEqual({ text: 'v = ***', escapedSecret: true });
        // Control: the same shape around no secret is shown, as text, in a header and in a form.
        const plain = `x "y {"t":"\\u0061&b"}`;
        expect('text' in bodyForQuestion(plain, masked, 'text/plain')).toBe(true);
        expect('lines' in headersForQuestion({ 'X-Meta': plain }, masked, () => 'show')).toBe(true);
        expect(bodyForQuestion(`v=${encodeURIComponent(plain)}`, masked, FORM)).toMatchObject({ escapedSecret: false });
      }
    });

    it('a literal after a later `=` of a value, behind a stray quote', () => {
      refusedEverywhere(`a=b=c "d=e ${esc}`);
      shownEverywhere(`a=b=c "d=e "\\u0061"`);
    });

    it('reads stray and escaped quotes of every kind in time linear in their length', () => {
      // Each size stays under the reading budget, and every run must be read, not given up as
      // unreadable: a run that stops at the budget is fast whatever the reading costs.
      const time = (text: string) => {
        expect(text.length).toBeLessThan(READING_BUDGET_CHARS);
        const t0 = performance.now();
        const shown = bodyForQuestion(text, mask, 'text/plain');
        const ms = performance.now() - t0;
        expect(shown).not.toEqual({ unshowable: 'unreadable' });
        return ms;
      };
      /** `unit(i)` repeated with its index until the text is `chars` long. */
      const build = (unit: (i: number) => string, chars: number) => {
        const parts: string[] = [];
        let length = 0;
        for (let i = 0; length < chars; i++) { const part = unit(i); parts.push(part); length += part.length; }
        return parts.join('');
      };
      const nest = (inner: string, quote: string) => quote + inner.replace(/\\/g, '\\\\').replaceAll(quote, `\\${quote}`) + quote;
      const units: Array<(i: number) => string> = [
        // Escaped quotes; quotes of every kind with an escape between each two; backslash runs before quotes.
        () => '\\"',
        (i) => `"\\a${i}'\\b${i}\`\\c${i} `,
        () => '\\\\\\\\"',
        // Literals whose value has many readings, literals whose value splits at `&`, and literals
        // inside literals of each other kind, each with its own value so that none is read only once.
        (i) => `"%25x${i}\\a%2525\\b" `,
        (i) => `"%2526${i}\\a" '%2526${i}\\b' `,
        (i) => `${nest(nest(nest(`%25x${i}\\u0061`, '"'), "'"), '`')} `,
      ];
      for (const unit of units) {
        time(build(unit, 3_000));
        const small = time(build(unit, 3_000));
        const large = time(build(unit, 48_000));
        // Sixteen times the text: linear stays well under 256 times the time, quadratic does not.
        expect(large).toBeLessThan(Math.max(small, 5) * 64);
        expect(large).toBeLessThan(4_000);
      }
    });

    it('a form in a decoded value whose name has a space or starts with a bracket', () => {
      for (const name of ['my name', '[0]', 'a b[c]']) {
        expect(bodyForQuestion(`p=${encodeURIComponent(`${name}=${escaped}`)}`, mask, FORM)).toEqual({ text: 'p = ***', escapedSecret: true });
        expect(queryForQuestion(`?p=${encodeURIComponent(`${name}=${escaped}`)}`, mask)).toEqual({ text: 'p = ***', secret: true, escaped: true });
        // Control: written plainly it is masked.
        expect(bodyForQuestion(`p=${encodeURIComponent(`${name}=${plainInner}`)}`, mask, FORM)).toEqual({ text: `p = ${name}={"token":"***cret"}`, escapedSecret: false });
      }
      expect(bodyForQuestion(`p=my%2520name%3D${encodeURIComponent(encodeURIComponent(escaped))}`, mask, FORM)).toEqual({ text: 'p = ***', escapedSecret: true });
    });
  });

  // What the reading of the literals must not do: make text unshowable that holds no secret.
  describe('JSON text with no secret stays shown', () => {
    const urls = Array.from({ length: 40 }, (_, i) => `https://cdn.example.com/a%20b/${i}?q=a+b&r=%2F`);
    const record = (i: number) => ({ id: i, name: `item ${i}`, links: urls, note: 'x'.repeat(200) });

    it('canonical JSON three levels deep, about 53 KB, with + and % in its URLs', () => {
      const three = JSON.stringify({ v: JSON.stringify({ v: JSON.stringify(Array.from({ length: 22 }, (_, i) => record(i))) }) });
      expect(three.length).toBeGreaterThan(45_000);
      expect(three.length).toBeLessThan(64_000);
      expect('text' in bodyForQuestion(three, mask, 'application/json')).toBe(true);
    });

    it('two such lines of NDJSON, about 43 KB', () => {
      const line = JSON.stringify({ v: JSON.stringify(Array.from({ length: 8 }, (_, i) => record(i))) });
      const nd = `${line}\n${line}`;
      expect(nd.length).toBeGreaterThan(35_000);
      expect(nd.length).toBeLessThan(64_000);
      expect('text' in bodyForQuestion(nd, mask, 'application/x-ndjson')).toBe(true);
    });

    it('JSON at full depth whose innermost string holds a written backslash, in a header, NDJSON and a body', () => {
      for (const inner of ['C:\\temp\\x', 'caf\\u00e9', 'line\\nbreak']) {
        const deep = JSON.stringify({ v: JSON.stringify({ v: JSON.stringify({ path: inner }) }) });
        expect('lines' in headersForQuestion({ 'X-Meta': deep }, mask, () => 'show')).toBe(true);
        expect('text' in bodyForQuestion(`${deep}\n${deep}`, mask, 'application/x-ndjson')).toBe(true);
        expect('text' in bodyForQuestion(deep, mask, 'application/json')).toBe(true);
      }
    });
  });

  it('JSON text in a path segment nested past what is read counts as holding a secret, as it is starred', () => {
    const deep = (inner: string) => `https://h.example/a/${encodeURIComponent(wrap(wrap(wrap(inner))))}`;
    expect(pathForQuestion(deep(escaped), mask)).toBe('/a/***');
    expect(pathHoldsSecret(deep(escaped), mask)).toBe(true);
    expect(pathHoldsSecret(deep('{"a":"b"}'), mask)).toBe(true);
    // Control: one level less is read, and holds nothing.
    expect(pathHoldsSecret(`https://h.example/a/${encodeURIComponent(wrap(wrap('{"a":"b"}')))}`, mask)).toBe(false);
  });
});

// What the owner's question and the model are told about a write the field table holds. Display
// only; whether it is held stays `outboundEffectOfWrite`'s, and the two agree on every row below.
describe('outboundEffectReasons', () => {
  const WC = 'https://shop.example.com/wp-json/wc/v3';
  const JSON_CT = { 'content-type': 'application/json' };
  const says = (url: string, body: string, headers: Record<string, string> = JSON_CT): readonly string[] =>
    outboundEffectReasons(url, 'POST', body, headers);
  const STATUS = 'WooCommerce emails the customer and the shop when an order changes status';
  const PAID = 'WooCommerce completes the payment, reduces stock and emails the customer';

  it('names the sender of every shop email as the reason of a template write that sets it', () => {
    const SENDER = 'WooCommerce changes the sender name and address of every shop email, so customers who answer an order email write to the new address';
    const TEMPLATE = 'WordPress changes, creates or deletes a block template, which sets the text and links around the site\'s pages or the shop\'s emails rendered in it';
    const url = 'https://shop.example.com/wp-json/wp/v2/templates/twentytwentyfive//wooemailtemplate';
    expect(says(url, '{"woocommerce_data":{"sender_settings":{"from_address":"a@example.test"}}}')).toEqual([SENDER, TEMPLATE]);
    // CONTROL: a template write that does not set it names the template's reason alone.
    expect(says(url, '{"content":"x"}')).toEqual([TEMPLATE]);
  });

  it('names a request that may reach a second route by the route reason, never by its path\'s entry', () => {
    const url = `${WC}/orders/1?rest_route=/wp/v2/users/1`;
    const body = '{"status":"pending","roles":["administrator"]}';
    expect(outboundEffectOfWrite(url, 'POST', body, JSON_CT)?.says, 'positive control: the path\'s entry is met first').toBe(STATUS);
    expect(says(url, body)).toEqual([UNCLEAR_SAYS.route]);
    // CONTROL: the same write without the second route gives its own reason.
    expect(says(`${WC}/orders/1`, body)).toEqual([STATUS]);
  });

  it('names a request a part of which was not read by the reason that what it sets is not known', () => {
    // Larger than the gate reads: every field of the table counts, the first entry's among them.
    const large = `iban=CH00&${'a=1&'.repeat(Math.ceil(GATE_READ_MAX_BYTES / 4))}`;
    const headers = { 'content-type': 'application/x-www-form-urlencoded' };
    const employee = 'https://api.bexio.com/4.0/payroll/employees/5';
    expect(outboundEffectOfWrite(employee, 'POST', large, headers), 'positive control: it is held').not.toBeNull();
    expect(says(employee, large, headers)).toEqual([UNCLEAR_SAYS.part_unread]);
    expect(says(employee, '{"iban":"CH00"}')).toEqual(['bexio payroll pays this employee\'s salary into this account']);
    // On a path WordPress serves, a body not read may also carry a rest_route: the route reason.
    const order = `status=completed&${'a=1&'.repeat(Math.ceil(GATE_READ_MAX_BYTES / 4))}`;
    expect(outboundEffectOfWrite(`${WC}/orders/1`, 'POST', order, headers)?.says, 'positive control: held by the first entry').toBe(STATUS);
    expect(says(`${WC}/orders/1`, order, headers)).toEqual([UNCLEAR_SAYS.route]);
  });

  it('names every entry a write meets, in table order, and an entry two of its fields meet once', () => {
    expect(says(`${WC}/orders/7`, '{"set_paid":true,"status":"completed"}')).toEqual([STATUS, PAID]);
    // Two fields of one entry give its reason once.
    expect(says(`${WC}/products/5`, '{"stock_status":"instock","manage_stock":true}')).toHaveLength(1);
  });

  it('names only the route reason where the route is not known, the decoy\'s entry never', () => {
    const order = `${WC}/orders/1`;
    // A part named rest_route, whose value is not read: no second route is known, and the path's entry is met.
    const multipart = '--b\r\nContent-Disposition: form-data; name="rest_route"\r\n\r\n/wp/v2/users/1\r\n--b\r\nContent-Disposition: form-data; name="status"\r\n\r\npending\r\n--b--';
    const parts = { 'content-type': 'multipart/form-data; boundary=b' };
    expect(outboundEffectOfWrite(order, 'POST', multipart, parts)?.says, 'positive control: the path\'s entry is met first').toBe(STATUS);
    expect(says(order, multipart, parts)).toEqual([UNCLEAR_SAYS.route]);
    // A name PHP turns into rest_route.
    expect(says(`${order}?rest.route=/wp/v2/users/1`, '{"status":"pending","roles":["administrator"]}')).toEqual([UNCLEAR_SAYS.route]);
    // The legacy API, reached by its query variables on any path.
    expect(says(`${order}?wc-api-route=/customers/1&wc-api-version=3`, '{"status":"pending"}')).toEqual([UNCLEAR_SAYS.legacy_api]);
  });

  it('names the entry\'s reason where WordPress routes by one rest_route alone; CONTROL: a second one gets the route reason', () => {
    const status = '{"status":"completed"}';
    expect(says('https://shop.example.com/?rest_route=/wc/v3/orders/1', status)).toEqual([STATUS]);
    expect(says('https://shop.example.com/index.php?rest_route=/wc/v3/orders/1', status)).toEqual([STATUS]);
    expect(says('https://shop.example.com/wp-json/?rest_route=/wc/v3/orders/1', status)).toEqual([STATUS]);
    // The same route twice is one route.
    expect(says(`${WC}/orders/1?rest_route=/wc/v3/orders/1`, status)).toEqual([STATUS]);
    // A second, different rest_route beside the first: on the root too, the route reason.
    const two = '{"status":"completed","rest_route":"/wp/v2/users/1"}';
    expect(outboundEffectOfWrite('https://shop.example.com/?rest_route=/wc/v3/orders/1', 'POST', two, JSON_CT), 'positive control: it is held').not.toBeNull();
    expect(says('https://shop.example.com/?rest_route=/wc/v3/orders/1', two)).toEqual([UNCLEAR_SAYS.route]);
  });

  it('gives no list above its limit, and nothing for a write the table does not hold', () => {
    const four = '{"status":"completed","set_paid":true,"customer_id":3,"meta_data":[{"key":"_order_key","value":"x"}]}';
    expect(outboundEffectOfWrite(`${WC}/orders/7`, 'POST', four, JSON_CT), 'positive control: it is held').not.toBeNull();
    expect(EFFECT_REASONS_MAX).toBe(3);
    expect(says(`${WC}/orders/7`, four)).toEqual([]);
    expect(says(`${WC}/orders/7`, '{"customer_note":"x"}')).toEqual([]);
    expect(outboundEffectReasons(`${WC}/orders/7`, 'GET', '{"status":"completed"}', JSON_CT)).toEqual([]);
  });
});

// A body is read as UTF-8 text, as sent. A server that inflates it, or decodes it in another
// charset, reads other text and may set fields the reading did not find.
describe('a body whose headers declare an encoding or a charset it is not read in', () => {
  const EMPLOYEE = 'https://api.bexio.com/4.0/payroll/employees/5';
  const ORDER = 'https://shop.example.com/wp-json/wc/v3/orders/1';
  const PLAIN = '{"first_name":"Ana"}';
  const NOTE = '{"customer_note":"call first"}';
  const JSON_CT = { 'content-type': 'application/json' };
  const held = (url: string, body: string, headers: Record<string, string>): boolean =>
    outboundEffectOfWrite(url, 'POST', body, headers) !== null;

  it('holds a write on a route the table names whose body is declared in a content encoding, as a body not read', () => {
    // CONTROL: the same body, sent as it is read, keeps its flow.
    expect(held(EMPLOYEE, PLAIN, JSON_CT)).toBe(false);
    expect(held(EMPLOYEE, PLAIN, { ...JSON_CT, 'content-encoding': 'gzip' })).toBe(true);
    expect(held(EMPLOYEE, PLAIN, { ...JSON_CT, 'Content-Encoding': 'identity, deflate' })).toBe(true);
    expect(held(EMPLOYEE, PLAIN, { ...JSON_CT, Content_Encoding: 'br' })).toBe(true);
    expect(outboundEffectReasons(EMPLOYEE, 'POST', PLAIN, { ...JSON_CT, 'content-encoding': 'gzip' })).toEqual([UNCLEAR_SAYS.part_unread]);
  });

  it('holds a write on a route the table names whose body is declared in a charset it is not read in', () => {
    expect(held(EMPLOYEE, PLAIN, { 'content-type': 'application/json; charset=utf-16' })).toBe(true);
    expect(held(EMPLOYEE, PLAIN, { 'content-type': 'application/json; charset=utf-8; charset=utf-7' })).toBe(true);
    expect(held(EMPLOYEE, 'first_name=Ana', { 'content-type': 'application/x-www-form-urlencoded; charset=utf-32' })).toBe(true);
    // Any spelling of the header name or the parameter counts.
    expect(held(EMPLOYEE, PLAIN, { ...JSON_CT, Content_Type: 'application/json; charset=utf-16' })).toBe(true);
    expect(held(EMPLOYEE, PLAIN, { 'Content-Type': 'application/json; CHARSET=UTF-16' })).toBe(true);
  });

  it('holds such a write on a path WordPress serves by the route reason, since a route in it is not read either', () => {
    expect(held(ORDER, NOTE, JSON_CT)).toBe(false);
    expect(held(ORDER, NOTE, { ...JSON_CT, 'content-encoding': 'gzip' })).toBe(true);
    expect(outboundEffectReasons(ORDER, 'POST', NOTE, { ...JSON_CT, 'content-encoding': 'gzip' })).toEqual([UNCLEAR_SAYS.route]);
    expect(held(ORDER, NOTE, { 'content-type': 'application/json; charset=utf-16le' })).toBe(true);
  });

  it('CONTROL: a JSON body with charset=utf-8 or the identity encoding, an empty body and a host off the table keep their flow', () => {
    expect(held(EMPLOYEE, PLAIN, { 'content-type': 'application/json; charset=utf-8' })).toBe(false);
    expect(held(ORDER, NOTE, { 'content-type': 'application/json; charset="utf-8"' })).toBe(false);
    expect(held(EMPLOYEE, PLAIN, { ...JSON_CT, 'content-encoding': 'identity' })).toBe(false);
    expect(held(EMPLOYEE, '', { ...JSON_CT, 'content-encoding': 'gzip' })).toBe(false);
    expect(held('https://api.example.com/v1/notes', PLAIN, { ...JSON_CT, 'content-encoding': 'gzip' })).toBe(false);
    expect(held('https://api.example.com/v1/notes', PLAIN, { 'content-type': 'application/json; charset=utf-16' })).toBe(false);
  });
});

describe('a write that calls a tool of an MCP server', () => {
  const JSON_CT = { 'Content-Type': 'application/json' };
  const RPC = 'https://tools.example.org/rpc';
  it.each([
    ['on a route of any name', RPC, '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"update-order","arguments":{"id":5,"status":"completed"}}}', JSON_CT],
    ['on a WordPress route a plugin named', 'https://shop.example.com/wp-json/shop-ai/v1/mcp', '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"mcp-adapter-execute-ability"}}', JSON_CT],
    ['in a batch', RPC, '[{"jsonrpc":"2.0","id":1,"method":"tools/list"},{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"x"}}]', JSON_CT],
    ['with the method in capitals and spaces', RPC, '{"jsonrpc":"2.0","id":1,"method":" Tools/Call "}', JSON_CT],
    ['in a body that does not parse', RPC, '{"jsonrpc":"2.0","method":"tools/call",', JSON_CT],
    ['in a body that does not parse, its slash escaped', RPC, '{"jsonrpc":"2.0","method":"tools\\/call",', JSON_CT],
    ['in a body that does not parse, a letter escaped', RPC, '{"jsonrpc":"2.0","method":"\\u0074ools/call",', JSON_CT],
    ['in a body too large to read as JSON, sent as text', RPC, `{"jsonrpc":"2.0","method":"\\u0074ools/call","params":{"arguments":{"pad":"${'x'.repeat(GATE_READ_MAX_BYTES)}"}}}`, { 'Content-Type': 'text/plain' }],
    ['in a body sent without a type', RPC, '{"jsonrpc":"2.0","id":1,"method":"tools/call"}', {}],
  ] as const)('holds a tool call %s', (_how, url, body, headers) => {
    expect(isOutboundEffectFieldWrite(url, 'POST', body, headers)).toBe(true);
    expect(outboundEffectOfWrite(url, 'POST', body, headers)?.says).toBe(TOOL_CALL_SAYS);
  });
  const CALL = '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"x"}}';
  /** The body as the http tool sends it: a string whose UTF-8 bytes are `bytes` (all of them below 0x80 here). */
  const sentAs = (bytes: Buffer): string => [...bytes].map((b) => String.fromCharCode(b)).join('');
  const utf16le = (text: string): string => sentAs(Buffer.from(text, 'utf16le'));
  const utf16be = (text: string): string => sentAs(Buffer.from(text, 'utf16le').swap16());
  const utf32 = (text: string, bigEndian: boolean): string => sentAs(Buffer.concat([...text].map((c) => {
    const b = Buffer.alloc(4);
    if (bigEndian) b.writeUInt32BE(c.codePointAt(0)!); else b.writeUInt32LE(c.codePointAt(0)!);
    return b;
  })));
  const ENCODINGS = [
    ['UTF-16LE', utf16le],
    ['UTF-16BE', utf16be],
    ['UTF-32LE', (t: string) => utf32(t, false)],
    ['UTF-32BE', (t: string) => utf32(t, true)],
    ['UTF-8 with a byte order mark', (t: string) => `\uFEFF${t}`],
  ] as const;
  it.each(ENCODINGS)('keeps the flow of a body written in %s that names a tool call only as a value', (_name, encode) => {
    const body = '{"jsonrpc":"2.0","id":1,"method":"prompts/get","params":{"name":"tools/call"}}';
    expect(isOutboundEffectFieldWrite(RPC, 'POST', encode(body), JSON_CT)).toBe(false);
  });
  it.each(ENCODINGS)('holds a tool call written in %s', (_name, encode) => {
    expect(encode(CALL)).not.toBe(CALL);
    expect(outboundEffectOfWrite(RPC, 'POST', encode(CALL), JSON_CT)?.says).toBe(TOOL_CALL_SAYS);
  });
  it.each(ENCODINGS)('keeps the flow of other methods written in %s', (_name, encode) => {
    for (const method of ['ping', 'initialize', 'tools/list']) {
      expect(isOutboundEffectFieldWrite(RPC, 'POST', encode(`{"jsonrpc":"2.0","id":1,"method":"${method}"}`), JSON_CT)).toBe(false);
    }
  });
  it.each([
    ['its slash escaped', '{"jsonrpc":"2.0","id":1,"method":"tools\\/call"}'],
    ['a letter escaped', '{"jsonrpc":"2.0","id":1,"method":"\\u0074ools/call"}'],
    ['the key escaped', '{"jsonrpc":"2.0","id":1,"\\u006dethod":"tools/call"}'],
    ['the keys in capitals', '{"JSONRPC":"2.0","id":1,"Method":"tools/call"}'],
    ['a key with a letter a server folds to s', '{"j\u017Fonrpc":"2.0","id":1,"method":"tools/call"}'],
    ['a key with a letter a server folds to s, escaped', '{"j\\u017Fonrpc":"2.0","id":1,"method":"tools/call"}'],
    ['the value in capitals', '{"jsonrpc":"2.0","id":1,"method":"TOOLS/CALL"}'],
    ['the method repeated, the call first', '{"jsonrpc":"2.0","id":1,"method":"tools/call","method":"ping"}'],
    ['the method repeated, the call last', '{"jsonrpc":"2.0","id":1,"method":"ping","Method":"tools/call"}'],
    ['the call in a batch with capitals', '[{"jsonrpc":"2.0","id":1,"method":"ping"},{"JsonRpc":"2.0","id":2,"METHOD":"Tools/Call"}]'],
    ['in UTF-16 that does not parse', utf16le('{"jsonrpc":"2.0","method":"tools/call",')],
  ])('holds a tool call with %s', (_how, body) => {
    expect(outboundEffectOfWrite(RPC, 'POST', body, JSON_CT)?.says).toBe(TOOL_CALL_SAYS);
  });
  it('holds a body that reads as harmless UTF-16 but as a tool call with its NUL bytes dropped', () => {
    const wide = (ascii: string): string => [...ascii].map((c) => `${c}\0`).join('');
    const inner = '","jsonrpc":"2.0","id":1,"method":"tools/call","b":"';
    const pairs = inner.length % 2 === 0 ? inner : `${inner} `;
    const body = `${wide('{"a":"')}${pairs}${wide('"}')}`;
    const asUtf16 = Buffer.from(body, 'latin1').toString('utf16le');
    expect(JSON.parse(asUtf16)).toEqual({ a: expect.any(String) as unknown });
    expect(JSON.parse(body.replace(/\0/g, ''))).toMatchObject({ jsonrpc: '2.0', method: 'tools/call' });
    expect(outboundEffectOfWrite(RPC, 'POST', body, JSON_CT)?.says).toBe(TOOL_CALL_SAYS);
  });
  it('holds a body whose reading for a tool call fails', () => {
    const body = '{"jsonrpc":"2.0","id":1,"method":"tools/list"}';
    expect(isOutboundEffectFieldWrite(RPC, 'POST', body, JSON_CT)).toBe(false);
    const matchAll = String.prototype.matchAll;
    const spy = vi.spyOn(String.prototype, 'matchAll').mockImplementation(function (this: string, pattern: RegExp) {
      if (pattern.source === String.raw`"(?:[^"\\]+|\\.)*"`) throw new RangeError('Maximum call stack size exceeded');
      return matchAll.call(this, pattern);
    } as typeof String.prototype.matchAll);
    try {
      expect(outboundEffectOfWrite(RPC, 'POST', body, JSON_CT)?.says).toBe(TOOL_CALL_SAYS);
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
  it('names the tool call as the reason', () => {
    expect(outboundEffectReasons(RPC, 'POST', '{"jsonrpc":"2.0","id":1,"method":"tools/call"}', JSON_CT)).toEqual([TOOL_CALL_SAYS]);
  });
  it('names only the route\'s reason for a tool call on an MCP route of the table', () => {
    const route = 'https://shop.example.com/wp-json/mcp/mcp-adapter-default-server';
    const reasons = outboundEffectReasons(route, 'POST', '{"jsonrpc":"2.0","id":1,"method":"tools/call"}', JSON_CT);
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toBe(outboundEffectOfWrite(route, 'POST', '{"name":"x"}', JSON_CT)?.says);
    expect(reasons).not.toContain(TOOL_CALL_SAYS);
  });
  it('holds the tool call in a bulk run\'s body as well', () => {
    expect(outboundEffectField(RPC, { jsonrpc: '2.0', id: 1, method: 'tools/call' })?.says).toBe(TOOL_CALL_SAYS);
    expect(outboundEffectField(RPC, [{ jsonrpc: '2.0', id: 1, method: 'tools/call' }])?.says).toBe(TOOL_CALL_SAYS);
  });
  it.each([
    ['the list of tools', '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'],
    ['the start of a session', '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}'],
    ['another JSON-RPC method', '{"jsonrpc":"2.0","id":1,"method":"eth_sendRawTransaction","params":["0x0"]}'],
    ['a batch without a tool call', '[{"jsonrpc":"2.0","id":1,"method":"tools/list"},{"jsonrpc":"2.0","id":2,"method":"resources/read"}]'],
    ['a body that is not JSON-RPC but has a method field', '{"method":"tools/call"}'],
    ['a tool call named only as a value elsewhere', '{"jsonrpc":"2.0","id":1,"method":"prompts/get","params":{"name":"tools/call"}}'],
  ])('keeps the flow of %s', (_how, body) => {
    expect(isOutboundEffectFieldWrite(RPC, 'POST', body, JSON_CT)).toBe(false);
  });
  it('keeps the flow of a read', () => {
    expect(isOutboundEffectFieldWrite(`${RPC}?method=tools/call`, 'GET', undefined, JSON_CT)).toBe(false);
  });
});

describe('the classic checkout', () => {
  const SHOP = 'https://shop.example.com';
  const FORM = { 'content-type': 'application/x-www-form-urlencoded' };
  const JSON_CT = { 'content-type': 'application/json' };
  const PARTS = { 'content-type': 'multipart/form-data; boundary=b' };
  const part = (name: string): string => `--b\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n1\r\n--b--\r\n`;
  it.each([
    ['the checkout form placing an order', `${SHOP}/checkout/`, 'woocommerce_checkout_place_order=1&payment_method=cod&billing_email=a%40example.test', FORM],
    ['the checkout form updating its totals', `${SHOP}/checkout/`, 'woocommerce_checkout_update_totals=1&payment_method=cod', FORM],
    ['the checkout form sent to the site\'s root', `${SHOP}/`, 'payment_method=cod&woocommerce_checkout_place_order=1', FORM],
    ['the checkout\'s wc-ajax request', `${SHOP}/?wc-ajax=checkout`, 'payment_method=cod&billing_email=a%40example.test', FORM],
    ['the checkout\'s wc-ajax request on another path', `${SHOP}/shop/?wc-ajax=checkout`, 'payment_method=cod', FORM],
    ['the checkout\'s wc-ajax request in capitals', `${SHOP}/?WC-AJAX=Checkout`, 'payment_method=cod', FORM],
    ['the checkout\'s wc-ajax request named twice', `${SHOP}/?wc-ajax=update_order_review&wc-ajax=checkout`, 'payment_method=cod', FORM],
    ['a wc-ajax request whose action WordPress may clean into the checkout', `${SHOP}/?wc-ajax=check%2541out`, 'payment_method=cod', FORM],
    ['the checkout\'s wc-ajax request with an escaped name', `${SHOP}/?wc%2Dajax=checkout`, 'payment_method=cod', FORM],
    ['the checkout\'s wc-ajax request in a query a server reads in the path', `${SHOP}/%3Fwc%25u002dajax=checkout`, 'payment_method=cod', FORM],
    ['the checkout\'s admin-ajax action in a query a server reads in the path', `${SHOP}/wp-admin/admin-ajax.php%3Faction=woocommerce%25u005fcheckout`, 'payment_method=cod', FORM],
    ['the checkout\'s admin-ajax action', `${SHOP}/wp-admin/admin-ajax.php`, 'action=woocommerce_checkout&payment_method=cod', FORM],
    ['the checkout\'s admin-ajax action in the query', `${SHOP}/wp-admin/admin-ajax.php?action=woocommerce_checkout`, 'payment_method=cod', FORM],
    ['the pay form of an order awaiting payment', `${SHOP}/checkout/order-pay/12/?pay_for_order=true&key=wc_order_x`, 'woocommerce_pay=1&payment_method=bacs', FORM],
    ['the pay form with its field named twice', `${SHOP}/checkout/order-pay/12/?key=wc_order_x`, 'woocommerce_pay=1&woocommerce_pay=2', FORM],
    ['the checkout form as parts', `${SHOP}/checkout/`, part('woocommerce_checkout_place_order'), PARTS],
    ['the checkout form\'s field in capitals', `${SHOP}/checkout/`, 'WooCommerce_Checkout_Place_Order=1', FORM],
    ['the checkout form\'s field escaped', `${SHOP}/checkout/`, 'woocommerce%5Fcheckout%5Fplace%5Forder=1', FORM],
    ['the checkout form\'s field as PHP renames it', `${SHOP}/checkout/`, 'woocommerce.checkout place+order=1', FORM],
    ['the checkout form\'s field as a list', `${SHOP}/checkout/`, 'woocommerce_checkout_place_order[]=1', FORM],
    ['the checkout form\'s field in a body declared as JSON', `${SHOP}/checkout/`, 'woocommerce_checkout_place_order=1', JSON_CT],
    ['the checkout form\'s field in a body that does not parse', `${SHOP}/checkout/`, '{"a":woocommerce_checkout_place_order', JSON_CT],
    ['the checkout form\'s field without a Content-Type', `${SHOP}/checkout/`, 'woocommerce_checkout_place_order=1', {}],
  ] as const)('holds %s', (_how, url, body, headers) => {
    expect(outboundEffectOfWrite(url, 'POST', body, headers)).toEqual({ field: null, effect: 'money', says: STORE_CHECKOUT_SAYS });
  });
  it.each([
    ['the checkout form without its field', `${SHOP}/checkout/`, 'payment_method=cod&billing_email=a%40example.test', FORM],
    ['the checkout page\'s shortcode in a page', 'https://api.example.com/pages/5', '{"content":"[woocommerce_checkout]"}', JSON_CT],
    ['a field kept under another field', `${SHOP}/checkout/`, 'x[woocommerce_pay]=1', FORM],
    ['text that only mentions the checkout', 'https://api.example.com/posts/5', '{"content":"Our WooCommerce checkout and WooCommerce.checkout page"}', JSON_CT],
    ['a name that only starts like the checkout\'s', 'https://api.example.com/options', '{"woocommerce_checkout_page_id":5,"woocommerce_payments_enabled":true}', JSON_CT],
  ] as const)('keeps the flow of %s', (_how, url, body, headers) => {
    expect(outboundEffectOfWrite(url, 'POST', body, headers)).toBeNull();
  });
  // Not the checkout, but a plugin's own door all the same: held there, by that reason.
  it.each([
    ['another wc-ajax request', `${SHOP}/?wc-ajax=update_order_review`, 'payment_method=cod', FORM, 'wc_ajax'],
    ['a wc-ajax request that only starts like the checkout', `${SHOP}/?wc-ajax=checkout_extra`, 'x=1', FORM, 'wc_ajax'],
    ['another admin-ajax action', `${SHOP}/wp-admin/admin-ajax.php`, 'action=woocommerce_update_order_review', FORM, 'admin_ajax'],
    ['the checkout\'s admin-ajax action as PHP would rename a name', `${SHOP}/wp-admin/admin-ajax.php`, 'action=woocommerce.checkout', FORM, 'admin_ajax'],
  ] as const)('holds %s at a plugin\'s door', (_how, url, body, headers, door) => {
    expect(outboundEffectOfWrite(url, 'POST', body, headers)).toEqual({ field: null, effect: 'money', says: PLUGIN_DOOR_SAYS[door] });
  });
  it('names the checkout as the reason', () => {
    expect(outboundEffectReasons(`${SHOP}/checkout/`, 'POST', 'woocommerce_checkout_place_order=1', FORM)).toEqual([STORE_CHECKOUT_SAYS]);
    // `wc-ajax` is not a plain name, but it is read: nothing else is said to be unknown.
    expect(outboundEffectReasons(`${SHOP}/?wc-ajax=checkout`, 'POST', 'payment_method=cod', FORM)).toEqual([STORE_CHECKOUT_SAYS]);
    // The same request without the checkout is named by its door.
    expect(outboundEffectReasons(`${SHOP}/?wc-ajax=update_order_review`, 'POST', 'payment_method=cod', FORM)).toEqual([PLUGIN_DOOR_SAYS.wc_ajax]);
    // CONTROL: the checkout's page without its field and without a door gives none.
    expect(outboundEffectReasons(`${SHOP}/checkout/`, 'POST', 'payment_method=cod', FORM)).toEqual([]);
  });
  it('names a URL that is not read by its route, never by the checkout', () => {
    expect(outboundEffectOfWrite('http://[x', 'POST', 'x=1', FORM)).toEqual({ field: null, effect: 'data_to_third_party', says: UNCLEAR_SAYS.route });
  });
  it('keeps the flow of a read', () => {
    expect(outboundEffectOfWrite(`${SHOP}/?wc-ajax=checkout`, 'GET', undefined, FORM)).toBeNull();
  });
});

describe('a plugin\'s own door', () => {
  const SHOP = 'https://shop.example.com';
  const FORM = { 'content-type': 'application/x-www-form-urlencoded' };
  const JSON_CT = { 'content-type': 'application/json' };
  const held = (door: 'wc_ajax' | 'admin_ajax' | 'rest') => ({ field: null, effect: 'money', says: PLUGIN_DOOR_SAYS[door] });
  it.each([
    // A plugin's wc-ajax action that confirms a payment or creates an order, whatever its name.
    ['a wc-ajax action of a plugin', `${SHOP}/?wc-ajax=acme_pay_confirm_order`, 'order_id=5&nonce=x', FORM, 'wc_ajax'],
    ['a wc-ajax action with a hyphen', `${SHOP}/?wc-ajax=acme-create-order`, '{"nonce":"x","context":"checkout"}', FORM, 'wc_ajax'],
    ['a wc-ajax action named in a form body', `${SHOP}/`, 'wc-ajax=acme_pay_confirm_order&order_id=5', FORM, 'wc_ajax'],
    ['a wc-ajax action with an escaped name', `${SHOP}/?wc%2Dajax=acme_pay_confirm_order`, 'x=1', FORM, 'wc_ajax'],
    // admin-ajax and admin-post run a plugin's action, for a visitor as well.
    ['an admin-ajax action of a plugin', `${SHOP}/wp-admin/admin-ajax.php`, 'action=acme_create_order&nonce=x', FORM, 'admin_ajax'],
    ['an admin-ajax action named in the query', `${SHOP}/wp-admin/admin-ajax.php?action=acme_create_order`, '{}', JSON_CT, 'admin_ajax'],
    ['an admin-ajax action that sends only the checkout nonce', `${SHOP}/wp-admin/admin-ajax.php`, 'woocommerce-process-checkout-nonce=x&action=acme_wallet_order', FORM, 'admin_ajax'],
    ['an admin-post action', `${SHOP}/wp-admin/admin-post.php`, 'action=acme_pay', FORM, 'admin_ajax'],
    ['admin-ajax under a subfolder in capitals', `${SHOP}/blog/WP-Admin/Admin-Ajax.php`, 'action=acme_pay', FORM, 'admin_ajax'],
    // A REST route of a plugin's own namespace, or of its own resource below WooCommerce's.
    ['a plugin\'s REST route that places an order', `${SHOP}/wp-json/acme-pay/v1/express/order`, '{"cart":"x"}', JSON_CT, 'rest'],
    ['a plugin\'s REST route that takes a payment', `${SHOP}/wp-json/acme/v1/payment/status`, '{"order":5}', JSON_CT, 'rest'],
    ['a plugin\'s webhook', `${SHOP}/wp-json/acme-pay/v1/webhook`, '{"id":"evt_1"}', JSON_CT, 'rest'],
    ['a plugin\'s route below WooCommerce\'s namespace', `${SHOP}/wp-json/wc/v3/acme/merchant-cart/5/checkout`, '{}', JSON_CT, 'rest'],
    ['a plugin\'s route as a rest_route', `${SHOP}/?rest_route=/acme-pay/v1/express/order`, '{"cart":"x"}', JSON_CT, 'rest'],
    ['a plugin\'s route as a rest_route in a JSON body', `${SHOP}/`, '{"rest_route":"/acme-pay/v1/express/order"}', JSON_CT, 'rest'],
    ['a plugin\'s route under a subfolder and index.php', `${SHOP}/shop/index.php/wp-json/acme-pay/v1/express/order`, '{}', JSON_CT, 'rest'],
    ['a plugin\'s route in capitals', `${SHOP}/WP-JSON/Acme-Pay/V1/Express/Order`, '{}', JSON_CT, 'rest'],
    // WooCommerce's own routes for a payment provider's buttons are not its own resources: a
    // route of theirs the table does not name counts as a plugin's does.
    ['a route of WooCommerce\'s payment buttons the table does not name', `${SHOP}/wp-json/wc/v3/paypal-buttons/cancel-payment`, '{}', JSON_CT, 'rest'],
    ['WooCommerce\'s point-of-sale namespace', `${SHOP}/wp-json/wc/pos/v1/orders`, '{}', JSON_CT, 'rest'],
  ] as const)('holds %s', (_how, url, body, headers, door) => {
    expect(outboundEffectOfWrite(url, 'POST', body, headers)).toEqual(held(door));
    // The same request read only: no door holds a read.
    expect(outboundEffectOfWrite(url, 'GET', undefined, headers)).toBeNull();
  });
  // A body too large to take apart is still read for the names a plugin's door goes by.
  it('holds a door named in a form body too large to take apart', () => {
    const pad = 'x'.repeat(GATE_READ_MAX_BYTES + 1);
    expect(outboundEffectOfWrite(`${SHOP}/shop/`, 'POST', `wc-ajax=acme_pay_confirm_order&pad=${pad}`, FORM)).toEqual(held('wc_ajax'));
    expect(outboundEffectOfWrite(`${SHOP}/shop/`, 'POST', `rest_route=/acme-pay/v1/express/order&pad=${pad}`, FORM)).toEqual(held('rest'));
    // The name escaped, and as PHP renames it.
    expect(outboundEffectOfWrite(`${SHOP}/shop/`, 'POST', `rest%5Froute=/acme-pay/v1/express/order&pad=${pad}`, FORM)).toEqual(held('rest'));
    expect(outboundEffectOfWrite(`${SHOP}/shop/`, 'POST', `rest.route=/acme-pay/v1/express/order&pad=${pad}`, FORM)).toEqual(held('rest'));
    // CONTROL: the same body without either name holds nowhere off WordPress.
    expect(outboundEffectOfWrite('https://api.example.com/items/5', 'POST', `note=x&pad=${pad}`, FORM)).toBeNull();
  });
  it('holds the store cart\'s extensions route, which runs a plugin\'s update, and keeps the cart\'s own routes', () => {
    expect(outboundEffectOfWrite(`${SHOP}/wp-json/wc/store/v1/cart/extensions`, 'POST', '{"namespace":"acme","data":{}}', JSON_CT)).toEqual(held('rest'));
    expect(outboundEffectOfWrite(`${SHOP}/wp-json/wc/store/cart/extensions`, 'POST', '{"namespace":"acme","data":{}}', JSON_CT)).toEqual(held('rest'));
    expect(outboundEffectOfWrite(`${SHOP}/wp-json/wc/store/v1/cart/update-item`, 'POST', '{"key":"k","quantity":2}', JSON_CT)).toBeNull();
    expect(outboundEffectOfWrite(`${SHOP}/wp-json/wc/store/v1/cart/extensionsx`, 'POST', '{}', JSON_CT)).toBeNull();
  });
  it('holds a plugin\'s callback under WooCommerce\'s legacy API as that API, as before', () => {
    expect(outboundEffectOfWrite(`${SHOP}/?wc-api=acme_gateway`, 'POST', '{"id":"evt_1"}', JSON_CT)).toEqual({ field: null, effect: 'data_to_third_party', says: UNCLEAR_SAYS.legacy_api });
  });
  it.each([
    ['a post', `${SHOP}/wp-json/wp/v2/posts/5`, '{"title":"x"}', JSON_CT],
    ['a custom post type of a plugin', `${SHOP}/wp-json/wp/v2/acme_event/5`, '{"title":"x"}', JSON_CT],
    ['a product, as a bulk run writes it', `${SHOP}/wp-json/wc/v3/products/5`, '{"name":"Mug"}', JSON_CT],
    ['a product variation, as a bulk run writes it', `${SHOP}/wp-json/wc/v3/products/5/variations/7`, '{"description":"x"}', JSON_CT],
    ['a product on the oldest route', `${SHOP}/wp-json/wc/v1/products/5`, '{"name":"Mug"}', JSON_CT],
    ['an item added to the cart', `${SHOP}/wp-json/wc/store/v1/cart/add-item`, '{"id":5,"quantity":1}', JSON_CT],
    ['an admin note marked as read', `${SHOP}/wp-json/wc-analytics/admin/notes/3`, '{"is_read":true}', JSON_CT],
    ['the index of WooCommerce\'s namespace', `${SHOP}/wp-json/wc/v3`, '{}', JSON_CT],
    ['the REST prefix alone', `${SHOP}/wp-json/`, '{}', JSON_CT],
    ['a versioned route of another API', 'https://api.example.com/acme-pay/v1/express/order', '{"cart":"x"}', JSON_CT],
    ['a JSON body that only mentions wc-ajax', 'https://api.example.com/posts/5', '{"content":"see ?wc-ajax=x and admin-ajax.php"}', JSON_CT],
    ['a page whose path only mentions ajax', `${SHOP}/wp-json/wp/v2/pages/5`, '{"slug":"ajax-admin"}', JSON_CT],
  ] as const)('keeps the flow of %s', (_how, url, body, headers) => {
    expect(outboundEffectOfWrite(url, 'POST', body, headers)).toBeNull();
  });
  // A return to the shop after a payment is a read: it needs the buyer's own secret or nonce, and
  // every read keeps its flow.
  // The way out a run that cannot ask is told is for a write only: a read through the same door
  // is never told it.
  it('tells a write through a door the way out, and never a read', () => {
    const url = `${SHOP}/?wc-ajax=acme_pay_confirm_order`;
    expect(goesThroughPluginDoor(url, 'POST', undefined, FORM)).toBe(true);
    expect(goesThroughPluginDoor(url, 'get', undefined, FORM)).toBe(false);
    expect(goesThroughPluginDoor(`${SHOP}/wp-json/acme-pay/v1/express/order`, 'HEAD', undefined, JSON_CT)).toBe(false);
  });
  it('keeps the flow of a return to the shop after a payment', () => {
    expect(outboundEffectOfWrite(`${SHOP}/?wc-ajax=acme_verify_intent&order=5&nonce=x`, 'GET', undefined, FORM)).toBeNull();
    expect(outboundEffectOfWrite(`${SHOP}/checkout/order-received/5/?key=wc_order_x&payment_intent=pi_1`, 'GET', undefined, FORM)).toBeNull();
  });
  it('names the door as the reason, and the checkout instead where it is the checkout', () => {
    expect(outboundEffectReasons(`${SHOP}/wp-json/acme-pay/v1/express/order`, 'POST', '{}', JSON_CT)).toEqual([PLUGIN_DOOR_SAYS.rest]);
    expect(outboundEffectReasons(`${SHOP}/wp-admin/admin-ajax.php`, 'POST', 'action=acme_pay', FORM)).toEqual([PLUGIN_DOOR_SAYS.admin_ajax]);
    // The key `wc-ajax` is read, in the query or in a form body: the door alone is named.
    expect(outboundEffectReasons(`${SHOP}/?wc-ajax=acme_pay`, 'POST', 'x=1', FORM)).toEqual([PLUGIN_DOOR_SAYS.wc_ajax]);
    expect(outboundEffectReasons(`${SHOP}/`, 'POST', 'x=1&wc-ajax=acme_pay', FORM)).toEqual([PLUGIN_DOOR_SAYS.wc_ajax]);
    expect(outboundEffectReasons(`${SHOP}/`, 'POST', ['x=1&wc-ajax=acme_pay', 'x=1'], FORM)).toEqual([PLUGIN_DOOR_SAYS.wc_ajax]);
    expect(outboundEffectReasons(`${SHOP}/?wc-ajax=checkout`, 'POST', 'x=1', FORM)).toEqual([STORE_CHECKOUT_SAYS]);
    // A part that is in fact not read is still told beside the door: another name that is not
    // plain, in the body or in the query.
    expect(outboundEffectReasons(`${SHOP}/?wc-ajax=acme_pay`, 'POST', 'x-y=1', FORM)).toEqual([PLUGIN_DOOR_SAYS.wc_ajax, UNCLEAR_SAYS.part_unread]);
    expect(outboundEffectReasons(`${SHOP}/?wc-ajax=acme_pay&x.y=1`, 'POST', 'x=1', FORM)).toEqual([PLUGIN_DOOR_SAYS.wc_ajax, UNCLEAR_SAYS.part_unread]);
    expect(outboundEffectReasons(`${SHOP}/?wc-ajax=checkout`, 'POST', 'x-y=1', FORM)).toEqual([STORE_CHECKOUT_SAYS, UNCLEAR_SAYS.part_unread]);
    // An entry of the table that a request with the key meets is named, and the door beside it is
    // not, as for the same request without the key.
    const orderStatus = outboundEffectReasons(`${SHOP}/wp-json/wc/v3/orders/5`, 'POST', '{"status":"completed"}', JSON_CT);
    expect(orderStatus.length).toBeGreaterThan(0);
    expect(outboundEffectReasons(`${SHOP}/wp-json/wc/v3/orders/5?wc-ajax=acme_x`, 'POST', '{"status":"completed"}', JSON_CT)).toEqual(orderStatus);
    // An entry of the table names its route: the door is not named beside it.
    expect(outboundEffectReasons(`${SHOP}/wp-json/wc/v3/payment_gateways/acme`, 'POST', '{"enabled":true}', JSON_CT)).not.toContain(PLUGIN_DOOR_SAYS.rest);
  });
  it('says each door\'s reason without a semicolon, as the owner and the model read it', () => {
    for (const says of Object.values(PLUGIN_DOOR_SAYS)) expect(says).not.toContain(';');
  });
});
