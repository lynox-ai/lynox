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
 *  neither call nor stray, unless it carries a decorator, which can call the member with arguments
 *  no counted call carries. Stray too: every `eval` (direct, indirect or aliased) and every
 *  `Function(…)` or `new Function(…)`, whose code is a string the tree does not read, and every
 *  `X.prototype[k]` with a key not written out, which reaches the member on any receiver.
 *  The limit: only `this` is read as the receiver. A receiver held by another name (a parameter,
 *  a cast) reaches the member by a key not written out unseen, when that name never came from an
 *  escaping `this` in this source (another module that holds the instance, say). */
export function memberUses(sf: ts.SourceFile, name: string): { calls: Call[]; stray: string[] } {
  const calls: Call[] = [];
  const stray: string[] = [];
  const lineOf = (node: ts.Node): number => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  for (const node of mentions(sf, name)) {
    const parent = node.parent;
    if ((ts.isMethodDeclaration(parent) || ts.isPropertyDeclaration(parent)) && parent.name === node) {
      if ((ts.getDecorators(parent) ?? []).length > 0) stray.push(`${lineOf(node)}: decorated ${printed(parent.name, sf)}`);
      continue;
    }
    const call = parent.parent;
    if (ts.isPropertyAccessExpression(parent) && parent.name === node && parent.expression.kind === ts.SyntaxKind.ThisKeyword
      && parent.questionDotToken === undefined && call !== undefined && ts.isCallExpression(call) && call.expression === parent && call.questionDotToken === undefined) {
      calls.push({ node: call, text: printed(call, sf), args: call.arguments, argText: call.arguments.map((a) => printed(a, sf)), in: enclosingName(call), line: lineOf(call) });
      continue;
    }
    stray.push(`${lineOf(node)}: ${printed(parent, sf)}`);
  }
  const stringCode = (node: ts.Node): boolean =>
    (ts.isIdentifier(node) && node.text === 'eval' && !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)
      && !(ts.isPropertyAssignment(node.parent) && node.parent.name === node))
    || ((ts.isCallExpression(node) || ts.isNewExpression(node)) && ts.isIdentifier(node.expression) && node.expression.text === 'Function');
  const unwrittenKey = (node: ts.Node): boolean => ts.isElementAccessExpression(node)
    && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'prototype'
    && !ts.isStringLiteralLike(node.argumentExpression) && !ts.isNumericLiteral(node.argumentExpression);
  const visit = (node: ts.Node): void => {
    if (stringCode(node) || unwrittenKey(node)) stray.push(`${lineOf(node)}: ${printed(node, sf)}`);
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
