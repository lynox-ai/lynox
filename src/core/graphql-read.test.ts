import { describe, it, expect } from 'vitest';
import { graphqlDocumentOnlyReads } from './graphql-read.js';

/** The grammar's reading of a document: queries and fragments only, or no read. */
describe('graphqlDocumentOnlyReads', () => {
  it.each([
    ['the shorthand', '{ shop { name } }'],
    ['a named query', 'query Products { products(first: 5) { nodes { id title } } }'],
    ['an anonymous query with variables', 'query ($n: Int = 5) { products(first: $n) { nodes { id } } }'],
    ['a variable default that is an object', 'query Q($f: F = {a: 1, b: [2, 3]}) { shop { name } }'],
    ['a directive with an object argument before the selection', 'query Q @cached(opts: {ttl: 5}) { shop { name } }'],
    ['two named queries', 'query A { shop { name } } query B { products(first: 1) { nodes { id } } }'],
    ['a query and its fragment', 'query A { products(first: 1) { nodes { ...P } } } fragment P on Product { id title }'],
    ['comments, commas and a byte-order mark', '\uFEFF# list\nquery A, { shop { name, id } } # done'],
    ['a string and a block string holding braces and keywords', 'query A { products(query: "title:{mutation}") { nodes { id } } x: shop { description(text: """ } mutation { """) } }'],
    ['an escaped quote in a string', 'query A { products(query: "a \\" b") { nodes { id } } }'],
    ['an escaped block quote', 'query A { shop { d(t: """ a \\""" b """) } }'],
    ['numbers', 'query A { products(first: 10, x: -1.5e3, y: 0) { nodes { id } } }'],
    ['a field named like a keyword', 'query A { shop { subscriptionContracts(first: 1) { nodes { id } } } }'],
    ['a spread and an inline fragment', 'query A { node(id: "1") { ...P ... on Product { id } } } fragment P on Node { id }'],
    ['the escapes a string may hold', 'query A { s(t: "\\" \\\\ \\/ \\b \\f \\n \\r \\t \\u00e9 \\u{1F600}") { x } }'],
    ['a tab in a string', 'query A { s(t: "a\tb") { x } }'],
  ])('reads %s as a read', (_label, doc) => {
    expect(graphqlDocumentOnlyReads(doc)).toBe(true);
  });

  it.each([
    ['a mutation', 'mutation { productDelete(input: {id: "1"}) { deletedProductId } }'],
    ['a named mutation', 'mutation M { productDelete(input: {id: "1"}) { deletedProductId } }'],
    ['a subscription', 'subscription S { x }'],
    ['a mutation behind a query', 'query A { shop { name } } mutation B { x }'],
    ['a mutation behind a fragment', 'fragment P on Product { id } mutation B { x }'],
    ['a mutation after a comment', '# just a query\nmutation { x }'],
    ['a type system definition', 'type Q { a: Int }'],
    ['an extension', 'extend type Q { a: Int }'],
    ['only a fragment', 'fragment P on Product { id }'],
    ['an empty document', ''],
    ['only blanks and comments', '  # nothing\n'],
    ['the shorthand beside a named query', '{ shop { name } } query B { shop { id } }'],
    ['two anonymous queries', 'query { a } query { b }'],
    ['an anonymous query beside a named one', 'query A { a } query { b }'],
    ['an unclosed selection set', 'query A { shop { name }'],
    ['a stray closing brace', 'query A { shop } }'],
    ['an unclosed string', 'query A { products(query: "abc) { nodes { id } } }'],
    ['a string across a line end', 'query A { products(query: "a\nb") { nodes { id } } }'],
    ['an unclosed block string', 'query A { shop { d(t: """ open) } }'],
    ['a line separator', 'query A {\u2028 shop { name } }'],
    ['a paragraph separator', 'query A { shop\u2029 { name } }'],
    ['a non-breaking space', 'query\u00A0A { shop { name } }'],
    ['a character the grammar has no token for', 'query A { shop { name } } ;'],
    ['a number running into a name', 'query A { products(first: 1x) { nodes { id } } }'],
    ['a number with two dots', 'query A { products(first: 1.2.3) { nodes { id } } }'],
    ['a definition that never reaches its selection set', 'query A'],
    ['an unbalanced parenthesis', 'query A($n: Int { shop { name } }'],
    ['a closing parenthesis first', 'query A) { shop { name } }'],
    ['a closing brace before the selection set', 'query A } { shop { name } }'],
    ['an object value left open before the selection set', 'query A ( { ) { x }'],
    ['a line separator in a string', 'query A { s(t: "a\u2028b") { x } }'],
    ['a paragraph separator in a comment', 'query A { s { x } } # a\u2029mutation { y }'],
    ['a line separator in a block string', 'query A { s(t: """ a\u2028b """) { x } }'],
    ['a control character in a string', 'query A { s(t: "a\u0001b") { x } }'],
    ['a unit separator in a string', 'query A { s(t: "a\u001Fb") { x } }'],
    ['a form feed in a comment', 'query A { s { x } } # a\u000Cb'],
    ['a delete character in a string', 'query A { s(t: "a\u007Fb") { x } }'],
    ['a delete character in a comment', 'query A { s { x } } # a\u007Fb'],
    ['a vertical tab between tokens', 'query A {\u000B s { x } }'],
    ['an escape a string may not hold', 'query A { s(t: "a\\xb") { x } }'],
    ['a backslash before a line end in a string', 'query A { s(t: "a\\\nb") { x } }'],
    ['a short unicode escape', 'query A { s(t: "\\u00g1") { x } }'],
    ['a lone dot', 'query A { s . { x } }'],
    ['two dots', 'query A { .. x }'],
  ])('does not read %s as a read', (_label, doc) => {
    expect(graphqlDocumentOnlyReads(doc)).toBe(false);
  });

  it('reads a long document in linear time', () => {
    const doc = `query A { ${'a { '.repeat(20_000)}b${' }'.repeat(20_000)} }`;
    const start = Date.now();
    expect(graphqlDocumentOnlyReads(doc)).toBe(true);
    expect(Date.now() - start).toBeLessThan(2_000);
  });
});
