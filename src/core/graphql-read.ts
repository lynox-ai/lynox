/**
 * Whether a GraphQL document only reads, told from its grammar: it lexes as the GraphQL
 * specification has it, and every definition at its top level is a query (`query …`, or the
 * shorthand `{ … }`) or a fragment. A mutation or a subscription is an operation of its own at the
 * top level and always starts with its keyword, so a document of queries and fragments runs
 * nothing else, whichever operation `operationName` picks.
 *
 * Fails closed: a character the grammar has no token for, a control character or a Unicode line or
 * paragraph separator anywhere (a comment and a string included), an escape a string may not hold,
 * a string or block string left open, an
 * unbalanced bracket, a definition of any other kind (a type system definition included), a
 * definition that never reaches its selection set, and an empty document are all "not only reads".
 * A loop over the text, no pattern that backtracks: the time is linear in the document.
 *
 * Kept apart from the word scan in `graphqlWrite` (`outbound-write.ts`), which looks for
 * `mutation` or `subscription` anywhere: the two read the document two ways, and a read must pass
 * both.
 */
export function graphqlDocumentOnlyReads(doc: string): boolean {
  const tokens = lexGraphql(doc);
  if (tokens === null || tokens.length === 0) return false;
  let i = 0;
  let operations = 0;
  let anonymous = false;
  while (i < tokens.length) {
    const start = tokens[i]!;
    if (start !== '{' && start !== 'query' && start !== 'fragment') return false;
    if (start !== 'fragment') {
      operations++;
      // The shorthand, or `query` with no name after it (`query {`, `query (`, `query @`).
      if (start === '{' || !isName(tokens[i + 1])) anonymous = true;
    }
    // Up to the selection set: the first `{` outside parentheses and brackets (variable defaults
    // and directive arguments may hold object values in braces of their own).
    let parens = 0;
    let brackets = 0;
    let values = 0;
    while (i < tokens.length && !(tokens[i] === '{' && parens === 0 && brackets === 0)) {
      const t = tokens[i]!;
      if (t === '(') parens++;
      else if (t === ')') parens--;
      else if (t === '[') brackets++;
      else if (t === ']') brackets--;
      else if (t === '{') values++;
      else if (t === '}') values--;
      if (parens < 0 || brackets < 0 || values < 0) return false;
      i++;
    }
    if (values !== 0) return false;
    if (i >= tokens.length) return false;
    // The selection set, to the brace that closes it.
    let depth = 0;
    do {
      const t = tokens[i]!;
      if (t === '{') depth++;
      else if (t === '}') depth--;
      i++;
    } while (i < tokens.length && depth > 0);
    if (depth !== 0) return false;
  }
  // An operation without a name may only stand alone (the specification's Lone Anonymous
  // Operation): a server may reject the rest or pick among them in a way this check cannot see.
  return operations > 0 && !(anonymous && operations > 1);
}

/** Whether a token is a name (not a punctuator, not a value). */
function isName(token: string | undefined): boolean {
  return token !== undefined && NAME_START.test(token[0]!);
}

/** The punctuators of the grammar, one character each; the spread `...` is read on its own. */
const PUNCTUATORS = new Set(['!', '$', '&', '(', ')', ':', '=', '@', '[', ']', '{', '|', '}']);

/**
 * A character no part of a document may hold, inside a comment, a string or a block string
 * included: a control character other than tab, line feed and carriage return, and the Unicode
 * line and paragraph separators, which GraphQL does not count as line ends while a reader
 * elsewhere may. Stricter than the grammar, which allows the separators in comments and strings:
 * a document that holds one is no read.
 */
const FORBIDDEN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u2028\u2029]/;

/** The escapes a string may hold after its backslash, besides `u`. */
const SIMPLE_ESCAPES = new Set(['"', '\\', '/', 'b', 'f', 'n', 'r', 't']);

const NAME_START = /[_A-Za-z]/;
const NAME_CONTINUE = /[_0-9A-Za-z]/;
const DIGIT = /[0-9]/;

/**
 * The document's tokens: names as their text, punctuators as their character, every value (a
 * number, a string, a block string) as `"value"`. `null` where the text does not lex.
 */
function lexGraphql(doc: string): string[] | null {
  if (FORBIDDEN.test(doc)) return null;
  const tokens: string[] = [];
  let i = 0;
  const n = doc.length;
  while (i < n) {
    const c = doc[i]!;
    // Ignored tokens: byte-order mark, blanks, line ends, commas, comments.
    if (c === '\uFEFF' || c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === ',') { i++; continue; }
    if (c === '#') {
      while (i < n && doc[i] !== '\n' && doc[i] !== '\r') i++;
      continue;
    }
    if (NAME_START.test(c)) {
      const from = i;
      while (i < n && NAME_CONTINUE.test(doc[i]!)) i++;
      tokens.push(doc.slice(from, i));
      continue;
    }
    if (c === '-' || DIGIT.test(c)) {
      const end = numberEnd(doc, i);
      if (end === null) return null;
      tokens.push('"value"');
      i = end;
      continue;
    }
    if (c === '"') {
      const end = doc.startsWith('"""', i) ? blockStringEnd(doc, i + 3) : stringEnd(doc, i + 1);
      if (end === null) return null;
      tokens.push('"value"');
      i = end;
      continue;
    }
    if (doc.startsWith('...', i)) { tokens.push('...'); i += 3; continue; }
    if (PUNCTUATORS.has(c)) { tokens.push(c); i++; continue; }
    return null;
  }
  return tokens;
}

/** The end of a number starting at `from`, or `null` where it is no IntValue or FloatValue. */
function numberEnd(doc: string, from: number): number | null {
  let i = from;
  if (doc[i] === '-') i++;
  if (doc[i] === '0') i++;
  else if (doc[i] !== undefined && /[1-9]/.test(doc[i]!)) { while (i < doc.length && DIGIT.test(doc[i]!)) i++; }
  else return null;
  if (doc[i] === '.') {
    i++;
    if (doc[i] === undefined || !DIGIT.test(doc[i]!)) return null;
    while (i < doc.length && DIGIT.test(doc[i]!)) i++;
  }
  if (doc[i] === 'e' || doc[i] === 'E') {
    i++;
    if (doc[i] === '+' || doc[i] === '-') i++;
    if (doc[i] === undefined || !DIGIT.test(doc[i]!)) return null;
    while (i < doc.length && DIGIT.test(doc[i]!)) i++;
  }
  // A number may not run into a name or another dot or digit (`0x1`, `1.2.3`).
  if (doc[i] !== undefined && (NAME_START.test(doc[i]!) || doc[i] === '.' || DIGIT.test(doc[i]!))) return null;
  return i;
}

/**
 * The end of a string whose body starts at `from`, or `null` where it is left open, breaks a line
 * or holds an escape the grammar does not have: `\\` followed by one of `"\\/bfnrt`, by `u` and
 * four hex digits, or by `u{` hex digits `}`.
 */
function stringEnd(doc: string, from: number): number | null {
  let i = from;
  while (i < doc.length) {
    const c = doc[i]!;
    if (c === '"') return i + 1;
    if (c === '\n' || c === '\r') return null;
    if (c !== '\\') { i++; continue; }
    const e = doc[i + 1];
    if (e !== undefined && SIMPLE_ESCAPES.has(e)) { i += 2; continue; }
    if (e !== 'u') return null;
    const fixed = /^[0-9A-Fa-f]{4}/.exec(doc.slice(i + 2, i + 6));
    if (fixed !== null) { i += 6; continue; }
    const braced = /^\{[0-9A-Fa-f]{1,8}\}/.exec(doc.slice(i + 2, i + 13));
    if (braced === null) return null;
    i += 2 + braced[0].length;
  }
  return null;
}

/** The end of a block string whose body starts at `from` (`\"""` does not close it), or `null`. */
function blockStringEnd(doc: string, from: number): number | null {
  let i = from;
  while (i < doc.length) {
    if (doc.startsWith('\\"""', i)) { i += 4; continue; }
    if (doc.startsWith('"""', i)) return i + 3;
    i++;
  }
  return null;
}
