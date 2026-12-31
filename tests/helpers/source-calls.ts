/**
 * Reads TypeScript source by its syntax tree, for tests that take stock of how code calls a
 * function. A call, its arguments and its keys are what the language says they are: a bracket in a
 * string, a template, a comment or a regex belongs to that token and ends nothing, an escaped name
 * is read decoded, and a computed or spread key is no name at all.
 */
import ts from 'typescript';

/** The source as a syntax tree; throws when it does not parse, so no part of it goes unread. */
export function parseSource(text: string, fileName = 'source.ts'): ts.SourceFile {
  const check = ts.transpileModule(text, { fileName, reportDiagnostics: true, compilerOptions: { target: ts.ScriptTarget.ESNext } });
  const error = (check.diagnostics ?? []).find((d) => d.category === ts.DiagnosticCategory.Error);
  if (error !== undefined) throw new Error(`${fileName} does not parse: ${ts.flattenDiagnosticMessageText(error.messageText, '\n')}`);
  return ts.createSourceFile(fileName, text, ts.ScriptTarget.ESNext, true, fileName.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
}

const printer = ts.createPrinter({ removeComments: true });

/** A node as the language reads it: printed without its comments, whitespace folded to one space. */
export function printed(node: ts.Node, sf: ts.SourceFile): string {
  return printer.printNode(ts.EmitHint.Unspecified, node, sf).replace(/\s+/g, ' ').trim();
}

/** The name a key or member is written with, as the language reads it: an identifier or a private
 *  name decoded from its escapes, a string or number key as its value; null when it is computed. */
export function nameOf(name: ts.PropertyName | ts.MemberName | undefined): string | null {
  if (name === undefined) return null;
  if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name)) return name.text;
  if (ts.isStringLiteral(name) || ts.isNumericLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) return name.text;
  return null;
}

/** The keys of an object literal as the language reads them, or null when the node is no object
 *  literal or one of its members has no plain name: a spread, a computed key, a method, an accessor. */
export function objectKeys(node: ts.Node | undefined): string[] | null {
  if (node === undefined || !ts.isObjectLiteralExpression(node)) return null;
  const out: string[] = [];
  for (const member of node.properties) {
    if (!ts.isPropertyAssignment(member) && !ts.isShorthandPropertyAssignment(member)) return null;
    const name = nameOf(member.name);
    if (name === null) return null;
    out.push(name);
  }
  return out;
}

/** The nearest named function, method or accessor around a node, as written (`#endGonePass`). */
export function enclosingName(node: ts.Node): string | null {
  for (let at: ts.Node | undefined = node.parent; at !== undefined; at = at.parent) {
    if ((ts.isFunctionDeclaration(at) || ts.isFunctionExpression(at) || ts.isMethodDeclaration(at) || ts.isGetAccessor(at) || ts.isSetAccessor(at)) && at.name !== undefined) {
      return nameOf(at.name);
    }
    if (ts.isConstructorDeclaration(at)) return 'constructor';
  }
  return null;
}

/** Every node that names `name`: an identifier or private name decoded from its escapes, or a
 *  string or template without substitutions whose text is the name. Comments are not nodes. */
export function mentions(sf: ts.SourceFile, name: string): ts.Node[] {
  const out: ts.Node[] = [];
  const visit = (node: ts.Node): void => {
    if ((ts.isIdentifier(node) || ts.isPrivateIdentifier(node) || ts.isStringLiteralLike(node)) && node.text === name) out.push(node);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

export interface Call {
  readonly node: ts.CallExpression;
  /** The whole call, printed. */
  readonly text: string;
  readonly args: readonly ts.Expression[];
  /** Each argument, printed. */
  readonly argText: readonly string[];
  /** The named function or method the call is written in. */
  readonly in: string | null;
  readonly line: number;
}

/** How the source uses the member `name` of `this`: each direct call `this.<name>(…)`, and every
 *  other mention as `stray` with its line — an optional call, an element access, an alias, a call
 *  through call, apply or bind, a string naming it. Besides, every `this` that escapes is stray:
 *  each `this` that is not the object of `this.x`, `this.#x` or `this['k']` with the key written
 *  out — in brackets, cast, bound to a name, handed on or returned — since what holds it can reach
 *  the member by a key not written out. This is strict on purpose: a `this` in a nested function or
 *  a class field counts too, even where it is not the class's own. The member's declaration is
 *  neither call nor stray. Stray too, each by its name wherever it stands, so no wrapper or alias
 *  hides it: every decorator, on the class or on any member, which can call the member with
 *  arguments no counted call carries; every `eval` and every `Function` outside a type reference,
 *  as a name or a string, whose code is a string the tree does not read; and every `prototype`,
 *  as a name or a string, unless `X.prototype` is read by a key written out or compared, since
 *  what holds a prototype reaches the member on any receiver; and every `__proto__`, a key
 *  written out whose value is itself a prototype.
 *  The limit: only `this` is read as the receiver. A receiver held by another name (a parameter,
 *  a cast, a global) reaches the member, or `eval`, by a key not written out unseen, when that name
 *  never came from an escaping `this` in this source (another module that holds the instance, say). */
export function memberUses(sf: ts.SourceFile, name: string): { calls: Call[]; stray: string[] } {
  const calls: Call[] = [];
  const stray: string[] = [];
  const lineOf = (node: ts.Node): number => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  for (const node of mentions(sf, name)) {
    const parent = node.parent;
    if ((ts.isMethodDeclaration(parent) || ts.isPropertyDeclaration(parent)) && parent.name === node) continue;
    const call = parent.parent;
    if (ts.isPropertyAccessExpression(parent) && parent.name === node && parent.expression.kind === ts.SyntaxKind.ThisKeyword
      && parent.questionDotToken === undefined && call !== undefined && ts.isCallExpression(call) && call.expression === parent && call.questionDotToken === undefined) {
      calls.push({ node: call, text: printed(call, sf), args: call.arguments, argText: call.arguments.map((a) => printed(a, sf)), in: enclosingName(call), line: lineOf(call) });
      continue;
    }
    stray.push(`${lineOf(node)}: ${printed(parent, sf)}`);
  }
  const named = (node: ts.Node, text: string): boolean => (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && node.text === text;
  const writtenKey = (key: ts.Expression): boolean => ts.isStringLiteralLike(key) || ts.isNumericLiteral(key);
  const comparing = new Set([ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken]);
  // `X.prototype` read by a key written out, or compared: every other mention hands the prototype on.
  const prototypeRead = (node: ts.Node): boolean => {
    const access = node.parent;
    if (!ts.isPropertyAccessExpression(access) || access.name !== node) return false;
    const holder = access.parent;
    return (ts.isPropertyAccessExpression(holder) && holder.expression === access)
      || (ts.isElementAccessExpression(holder) && holder.expression === access && writtenKey(holder.argumentExpression))
      || (ts.isBinaryExpression(holder) && comparing.has(holder.operatorToken.kind));
  };
  const strayNode = (node: ts.Node): boolean => ts.isDecorator(node)
    || named(node, 'eval')
    || (named(node, 'Function') && !ts.isTypeReferenceNode(node.parent))
    || (named(node, 'prototype') && !prototypeRead(node))
    || named(node, '__proto__');
  const visit = (node: ts.Node): void => {
    if (strayNode(node)) stray.push(`${lineOf(node)}: ${printed(node.parent, sf)}`);
    if (node.kind === ts.SyntaxKind.ThisKeyword) {
      const holder = node.parent;
      const read = (ts.isPropertyAccessExpression(holder) && holder.expression === node)
        || (ts.isElementAccessExpression(holder) && holder.expression === node
          && (ts.isStringLiteralLike(holder.argumentExpression) || ts.isNumericLiteral(holder.argumentExpression)));
      if (!read) stray.push(`${lineOf(node)}: ${printed(holder, sf)}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { calls, stray };
}
