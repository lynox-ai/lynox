/**
 * Census of the sinks that write an error's own text to stderr or the console. A contained
 * run's errors leave as class and status (`error-egress.ts`); a NEW sink that prints
 * `err.message`, `String(err)`, the whole error object or a response body without going
 * through `errorText` fails here, so none is added silently.
 *
 * The census is by FORM, not by data flow: it sees the shapes listed in `rawHere` and nothing
 * else, and only in calls `sinkKind` names; a shape not listed there passes. A printed name counts
 * when its declaration, as the name resolves, holds such a shape (`const msg = err.message`); a
 * name declared from another name, or assigned later, is not followed, nor is a name bound by
 * destructuring (`const { message } = err`) or text joined with `+`. And it counts per file: one raw sink removed and another added in the same file passes. The existing sites are frozen per file with their count, NOT judged safe one by one:
 * most write internal state errors (SQLite, init, the file system) on paths that carry no
 * provider answer; the ones judged by hand are named in `JUDGED` (whole files) and
 * `JUDGED_SINKS` (single sinks). Neither exempts anything: the counts still hold, and a judgement
 * only records why a frozen sink's text may stay.
 */
import { it, expect } from 'vitest';
import ts from 'typescript';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const SRC = join(import.meta.dirname, '..');
const ERRISH = /^(err|e|error|reason|cause|ex|exc|[a-z]+(Err|Error))$/;
const BODYISH = /^(body|bodyText|errText|errBody|responseText|respText|responseBody)$/;

/**
 * Calls that write their arguments to the log without being `console` or `process.stderr.write`:
 * a logger handed in (`deps.log`, `this.log`, `inputs.log`, `notes.warn`), one kept on the object
 * (`this.warn`), one named `log`/`warn`/`error`, and `logger.*`. They format their arguments as a
 * console call does, so they are read as one.
 */
const LOGGER_CALLEE = /^((this\.)?(deps|inputs|notes|opts|options|logger)\.)?(log|warn|error)$|^this\.(log|warn)$|^(this\.)?logger\.(error|warn|info|debug|log)$/;

function sinkKind(call: ts.CallExpression): 'stderr' | 'console' | null {
  const callee = call.expression.getText();
  if (callee === 'process.stderr.write') return 'stderr';
  if (/^console\.(error|warn|log|info|debug)$/.test(callee)) return 'console';
  if (LOGGER_CALLEE.test(callee)) return 'console';
  return null;
}

/**
 * The value under wrappers that keep its text: parentheses, `!`, `as`, `satisfies`, `<T>`,
 * and `String(…)`.
 */
function unwrap(node: ts.Expression): ts.Expression {
  for (;;) {
    if (ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node) || ts.isAsExpression(node)
      || ts.isSatisfiesExpression(node) || ts.isTypeAssertionExpression(node)) node = node.expression;
    else if (ts.isCallExpression(node) && node.expression.getText() === 'String' && node.arguments.length === 1 && node.arguments[0]) node = node.arguments[0];
    else return node;
  }
}

/**
 * Does `node` hold an error or its text under an error-like name: `err`, `f.error`, `res?.reason`,
 * `f['error']`, either side of `??` or `||`, under the wrappers `unwrap` removes?
 */
function errish(node: ts.Expression): boolean {
  const n = unwrap(node);
  if (ts.isBinaryExpression(n)) {
    const op = n.operatorToken.kind;
    return (op === ts.SyntaxKind.QuestionQuestionToken || op === ts.SyntaxKind.BarBarToken) && (errish(n.left) || errish(n.right));
  }
  if (ts.isIdentifier(n)) return ERRISH.test(n.text);
  if (ts.isPropertyAccessExpression(n)) return ERRISH.test(n.name.text);
  if (ts.isElementAccessExpression(n) && ts.isStringLiteralLike(n.argumentExpression)) return ERRISH.test(n.argumentExpression.text);
  return false;
}

/**
 * The value a printed name was declared with, as TypeScript resolves the name: the nearest
 * enclosing block, case clause or file that declares it with `const`/`let`/`var`. A parameter of
 * an enclosing function, a catch variable or a loop variable with that name hides any outer
 * declaration and is no alias. Null when no declaration in reach has an initializer.
 */
function declaredValue(id: ts.Identifier): ts.Expression | null {
  for (let p: ts.Node | undefined = id.parent; p !== undefined; p = p.parent) {
    if (ts.isFunctionLike(p) && p.parameters.some((q) => ts.isIdentifier(q.name) && q.name.text === id.text)) return null;
    if (ts.isCatchClause(p) && p.variableDeclaration && ts.isIdentifier(p.variableDeclaration.name) && p.variableDeclaration.name.text === id.text) return null;
    if ((ts.isForStatement(p) || ts.isForOfStatement(p) || ts.isForInStatement(p)) && p.initializer && ts.isVariableDeclarationList(p.initializer)
      && p.initializer.declarations.some((d) => ts.isIdentifier(d.name) && d.name.text === id.text)) return null;
    if (ts.isBlock(p) || ts.isSourceFile(p) || ts.isModuleBlock(p) || ts.isCaseClause(p) || ts.isDefaultClause(p)) {
      for (const st of p.statements) {
        if (!ts.isVariableStatement(st)) continue;
        for (const d of st.declarationList.declarations) {
          if (ts.isIdentifier(d.name) && d.name.text === id.text) return d.initializer ?? null;
        }
      }
    }
  }
  return null;
}

/**
 * A name the sink prints that is not error-like itself but was declared with a raw form: the
 * alias form, one step deep (`const msg = err.message`, later `${msg}`). The value it was given
 * is read with the same rules, without following a further alias, and each raw form in it is one
 * alias form (`msg = err.message`, `msg = String(err)`). Only a declaration counts: a later
 * assignment (`msg = err.message`) is not followed. Empty when the name is no alias.
 */
function aliasHits(node: ts.Expression, kind: 'stderr' | 'console', follow: boolean): string[] {
  const n = unwrap(node);
  if (!follow || !ts.isIdentifier(n) || ERRISH.test(n.text)) return [];
  const init = declaredValue(n);
  if (init === null) return [];
  // A name given the error itself, or its text kept in a property (`const detail = err`,
  // `const failure = f.error`), prints that error wherever the name is printed.
  if (errish(init)) return [`${n.text} = ${init.getText()}`];
  return rawForms(init, kind, true, false).map((hit) => `${n.text} = ${hit}`);
}

/** An identifier that names a property or the function called, not a value. */
function isNameOnly(id: ts.Identifier): boolean {
  const p = id.parent;
  return (ts.isPropertyAccessExpression(p) && p.name === id) || (ts.isCallExpression(p) && p.expression === id)
    || (ts.isPropertyAssignment(p) && p.name === id);
}

/** `res.status`: a field read off the name, which prints the field, not the name's text. `msg.slice(…)` is not one. */
function isFieldRead(id: ts.Identifier): boolean {
  const p = id.parent;
  return ts.isPropertyAccessExpression(p) && p.expression === id && !(ts.isCallExpression(p.parent) && p.parent.expression === p);
}

/**
 * Every raw-error form in `node`, in source order. A node that is a form itself is not searched
 * further; `errorText(...)` subtrees are the sanctioned form.
 */
function rawForms(node: ts.Node, kind: 'stderr' | 'console', topLevelArg: boolean, follow = false): string[] {
  const here = rawHere(node, kind, topLevelArg, follow);
  if (here !== undefined) return here;
  const out: string[] = [];
  node.forEachChild((child) => { out.push(...rawForms(child, kind, false, follow)); });
  return out;
}

/**
 * `node` itself as raw-error forms: one, or for an alias each form of its declaration; empty for a
 * sanctioned subtree; undefined to search its children.
 */
function rawHere(node: ts.Node, kind: 'stderr' | 'console', topLevelArg: boolean, follow: boolean): string[] | undefined {
  if (ts.isCallExpression(node) && /^(errorText|reducedErrorText|processErrorText)$/.test(node.expression.getText())) {
    // `errorText(err, false)` is the full text under another name.
    if (node.expression.getText() === 'errorText' && node.arguments[1]?.kind === ts.SyntaxKind.FalseKeyword) return [node.getText()];
    return [];
  }
  if (ts.isPropertyAccessExpression(node) && (node.name.text === 'message' || node.name.text === 'stack')) return [node.getText()];
  if (ts.isCallExpression(node)) {
    const callee = node.expression.getText();
    const arg = node.arguments[0];
    if (callee === 'String' && arg && ts.isIdentifier(arg) && ERRISH.test(arg.text)) return [node.getText()];
    if (/(^|\.)getErrorMessage$/.test(callee)) return [node.getText()];
  }
  // `JSON.stringify(err)`: a string error, or a response object kept as the error, comes out whole.
  if (ts.isCallExpression(node) && node.expression.getText() === 'JSON.stringify' && node.arguments[0] && errish(node.arguments[0])) return [node.getText()];
  // `${err}`, and the same text kept in a property first: `${f.error}`, `${result.reason}`.
  if (ts.isTemplateSpan(node) && errish(node.expression)) return [`\${${node.expression.getText()}}`];
  // `result.body` reads a body; the key of an object literal (`{ body: payload }`) does not.
  if (ts.isIdentifier(node) && !(ts.isPropertyAssignment(node.parent) && node.parent.name === node) && BODYISH.test(node.text)) return [node.text];
  // A console call formats a whole error object: message and stack, also inside an object literal.
  if (kind === 'console' && topLevelArg && ts.isExpression(node) && errish(node)) return [node.getText()];
  const literal = kind === 'console' && topLevelArg && ts.isExpression(node) ? unwrap(node) : null;
  if (literal && ts.isObjectLiteralExpression(literal)) {
    for (const p of literal.properties) {
      if (ts.isShorthandPropertyAssignment(p) && ERRISH.test(p.name.text)) return [node.getText()];
      if (ts.isPropertyAssignment(p) && errish(p.initializer)) return [node.getText()];
    }
  }
  // A name in a value position anywhere in the argument, also inside a call (`${mask(detail)}`);
  // not the name of a property or the callee.
  if (ts.isIdentifier(node) && !isNameOnly(node) && !isFieldRead(node)) { const hits = aliasHits(node, kind, follow); if (hits.length > 0) return hits; }
  return undefined;
}

/** A raw sink: its line, its first raw form, every raw form of the call in source order, and the call's text. */
interface RawSink { line: number; form: string; forms: string[]; call: string }

/** Every raw sink in one source text, with the text of its call. */
function rawSinks(fileName: string, text: string): RawSink[] {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const out: RawSink[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const kind = sinkKind(node);
      if (kind) {
        const forms = node.arguments.flatMap((arg) => rawForms(arg, kind, true, true));
        if (forms[0] !== undefined) out.push({ line: sf.getLineAndCharacterOfPosition(node.getStart()).line + 1, form: forms[0], forms, call: node.getText() });
      }
    }
    node.forEachChild(visit);
  };
  visit(sf);
  return out;
}

/** `file:line  form` for every raw sink in one source text. */
function census(fileName: string, text: string): string[] {
  return rawSinks(fileName, text).map((s) => `${fileName}:${String(s.line)}  ${s.form}`);
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return sourceFiles(p);
    return p.endsWith('.ts') && !p.endsWith('.test.ts') && !p.endsWith('.d.ts') ? [p] : [];
  });
}

/**
 * Sites judged by hand, beyond "internal state error": why their text may stay.
 * - transcribe/mistral-voxtral.ts: the provider body of a transcription; its input is the
 *   user's audio, never a store read.
 * - core/llm-wire-rules.ts: the wire rule's own refusal text, built by lynox.
 * - core/mistral-health-check.ts: the answer to the boot-time GET of the model list, which
 *   sends no run data.
 */
const JUDGED = [
  'core/transcribe/mistral-voxtral.ts', 'core/llm-wire-rules.ts', 'core/mistral-health-check.ts',
];

/**
 * Single sinks judged by hand, for a file whose other sinks are not: those on the paths a store
 * connection runs (setup, grant, renewal, bulk ledger), and those a run, a schedule or an HTTP
 * request reaches (memory mirrors, the worker's trigger sweeps, workflow questions, the routes
 * that delete or erase). Each `why` names what can throw in its try block, and none of it carries
 * text a store, a provider, a model or a user wrote. `marker` is a literal of the call and
 * must match exactly `count` raw sinks of the file, so a judgement fails when its log line moves
 * away, changes or multiplies. `forms` are the raw forms those calls print, in source order, as
 * `rawSinks` reads them: a judged call that starts to print another error text (`${detail}` turned
 * into `${err.message}`) fails, though its marker and count still hold. A raw form is what the
 * census sees, so a name it does not resolve (a value joined with `+`, a name assigned later) can
 * still change unseen. It does NOT see a change in what the try block calls: a provider
 * call added there, or a callee that starts to reach the network, leaves the judgement green and
 * the `why` false. Whoever changes such a try block judges its sink again, and so does whoever adds a
 * caller to a helper that holds a judged sink (its try blocks are its callers'). A sink whose error can
 * quote such text (a JSON.parse of stored data, a cron or a name a model wrote) is not judged but
 * routed through processErrorText.
 */
const JUDGED_SINKS: Record<string, { marker: string; count: number; forms: string[]; why: string }[]> = {
  'core/config.ts': [
    { marker: 'Invalid config in', count: 1, forms: ['result.error.issues[0]?.message'], why: 'a schema issue about the local config file; the issue message names the expected type, a schema bound or option list, a fixed refine or format text, or an unknown key (a key name from the file, never a value); no message quotes a value read' },
  ],
  'core/workflow-questions.ts': [
    { marker: 'asking a workflow question failed', count: 1, forms: ['err.message', 'String(err)'], why: 'lynox constants, a session id, or the SQLite insert; the question text is bound, never quoted' },
    { marker: 'withdrawing a workflow question failed', count: 1, forms: ['err.message', 'String(err)'], why: 'a prompt expiry UPDATE by id' },
    { marker: 'writing a workflow question to its thread failed', count: 1, forms: ['err.message', 'String(err)'], why: 'SQLite or a constant error; the message text is bound, never quoted' },
    { marker: "recording a workflow question's delivery failed", count: 1, forms: ['err.message', 'String(err)'], why: 'the notify never rejects and the delivery reporter catches its own' },
  ],
  'core/worker-loop.ts': [
    { marker: 'session abort threw while stopping', count: 1, forms: ['err.message', 'String(err)'], why: 'the engine agent abort is an AbortController abort; a member abort that throws is caught' },
    { marker: 'answer re-arm failed', count: 1, forms: ['err.message', 'String(err)'], why: 'SQLite reads and updates by trigger id' },
    { marker: 'prompt settle failed for', count: 1, forms: ['err.message', 'String(err)'], why: 'a prompt expiry UPDATE by trigger id' },
    { marker: 'wait sweep failed', count: 1, forms: ['err.message', 'String(err)'], why: 'SQLite reads by id; the record and settle calls inside catch their own' },
    { marker: 'consent reminder failed', count: 1, forms: ['err.message', 'String(err)'], why: 'a SQLite claim of reminder rows; the notify is not awaited' },
    { marker: 'Not started${again}', count: 1, forms: ['${reason}'], why: 'reason is built by lynox from the budget caps' },
    { marker: '] park failed for', count: 1, forms: ['err.message', 'String(err)'], why: 'a SQLite UPDATE of status and deadline' },
    { marker: 'prompt drain failed for', count: 1, forms: ['err.message', 'String(err)'], why: 'a prompt expiry UPDATE by id' },
    { marker: 'prompt detach failed for', count: 1, forms: ['err.message', 'String(err)'], why: 'a trigger release UPDATE by id' },
    { marker: 'un-park failed for', count: 1, forms: ['err.message', 'String(err)'], why: 'the end of a trigger wait: SQLite' },
  ],
  'core/wire-capture.ts': [
    { marker: 'wire capture sink refused', count: 1, forms: ['${reason}'], why: 'reason is built from the env-configured sink path and its file mode' },
    { marker: 'prune of ${dir} failed', count: 1, forms: ['err.message', 'String(err)'], why: 'fs errno on the env-configured sink dir and lynox-named capture files' },
  ],
  'core/run-history.ts': [
    { marker: 'History database corrupted', count: 1, forms: ['msg = err.message', 'msg = String(err)'], why: 'the open and integrity check of history.db: SQLite names the file state, pages or index entries, never a row value' },
    { marker: 'verb-graph mirror write failed', count: 1, forms: ['err.message', 'String(err)'], why: 'the task mirror upsert and the assignee subject it may create: SQLite, no values in the message' },
  ],
  'core/retrieval-engine.ts': [
    { marker: 'recall ${method} fell back to legacy', count: 1, forms: ['err.message', 'String(err)'], why: 'the recall reads: SQLite' },
  ],
  'core/onboarding-promotion.ts': [
    { marker: 'profile seed stopped after', count: 1, forms: ['err.message', 'String(err)'], why: 'BlockOverLimitError names the block id and lengths; otherwise SQLite' },
    { marker: 'profile seed failed', count: 1, forms: ['err.message', 'String(err)'], why: 'the block read and the seed INSERT: SQLite' },
  ],
  'core/managed-hook.ts': [
    { marker: 'Managed usage report error', count: 1, forms: ['msg = err.message', 'msg = String(err)'], why: 'the fetch of the control plane usage endpoint and the parse of its answer: a network errno, a timeout, or the parse error quoting what the control plane answered; the body sent is lynox counts' },
    { marker: 'Managed usage DROP', count: 1, forms: ['${reason}'], why: 'reason is one of four lynox literals; the rest are counts' },
    { marker: 'Managed setup-pot report error', count: 1, forms: ['msg = err.message', 'msg = String(err)'], why: 'the POST to the control plane setup-pot route and the parse of its answer: a network errno, a timeout, or the parse error quoting what the control plane answered; the batch sent holds only run ids, model tiers and cent counts' },
    { marker: 'Managed setup-pot report DROP', count: 1, forms: ['${reason}'], why: 'reason is one of five lynox literals (pot-report-expired, pot-queue-full, pot-binding-expired, pot-named-without-admission, shutdown-unflushed); the rest are counts' },
  ],
  'core/knowledge-store.ts': [
    { marker: 'could not drop the retired line', count: 1, forms: ['err.message', 'String(err)'], why: 'BlockOverLimitError names the block id and lengths; otherwise SQLite' },
    { marker: 'profile seed backfill failed', count: 1, forms: ['err.message', 'String(err)'], why: 'the seed marker, block and entry reads and the seed INSERT: SQLite' },
  ],
  'core/knowledge-layer.ts': [
    { marker: 'gc mirror failed', count: 1, forms: ['err.message', 'String(err)'], why: 'the stub GC after every 50th run: SQLite deletes, no values in the message' },
    { marker: 'consolidation mirror failed', count: 1, forms: ['err.message', 'String(err)'], why: 'supersede and confirmation counts by id in one SQLite transaction' },
    { marker: '[lynox:subject-graph] mirror failed for', count: 1, forms: ['err.message', 'String(err)'], why: 'subject-graph mirror writes: SQLite, or lynox errors naming ids and kinds only' },
    { marker: 'fell back to legacy: ', count: 1, forms: ['err.message', 'String(err)'], why: 'engine.db reads: SQLite; decryption never throws and the alias parses are guarded' },
    { marker: '[lynox:mirror-parity] CRITICAL', count: 1, forms: ['err.message', 'String(err)'], why: 'supersede, erase, purge, deactivate and the store read-back, all SQLite by id; the extractors swallow model errors' },
    { marker: 'text-edit mirror failed', count: 1, forms: ['err.message', 'String(err)'], why: 'a stub text UPDATE: SQLite names columns, never values' },
    { marker: 'confidence mirror (', count: 1, forms: ['err.message', 'String(err)'], why: 'a confidence UPDATE by id' },
    { marker: 'tier-raise mirror failed', count: 1, forms: ['err.message', 'String(err)'], why: 'stub supersede and upsert: SQLite' },
  ],
  'core/memory-graph-store.ts': [
    { marker: 'gc reap failed', count: 1, forms: ['err.message', 'String(err)'], why: 'the subject reap after the stub GC: deletes and merge closure by id in one SQLite transaction; the cross-store probes catch their own errors and report them reduced' },
  ],
  'core/crm.ts': [
    { marker: 'CRM contact mirror failed', count: 1, forms: ['err.message', 'String(err)'], why: 'subject-graph mirror writes: SQLite, or lynox errors naming ids and kinds only' },
  ],
  'core/api-store.ts': [
    { marker: 'Hosts of grant for', count: 2, forms: ['err.message', 'String(err)', 'err.message', 'String(err)'], why: 'ledger.recordHosts over hosts lynox derives from the profile' },
    { marker: 'Renewed credential for', count: 1, forms: ['err.message', 'String(err)'], why: 'the row write of a profile lynox built' },
    { marker: 'Grant ${reason} for', count: 1, forms: ['${reason}', 'err.message', 'String(err)'], why: 'ledger.mint, the in-memory vault fingerprints, recordHosts and the row write, in one local transaction' },
    { marker: 'Import waits — could not read', count: 1, forms: ['err.message', 'String(err)'], why: 'fs errno naming the profile file, which the line already prints' },
    { marker: 'Import transaction failed', count: 1, forms: ['err.message', 'String(err)'], why: 'the atomic upsert of the parsed rows: SQLite, bound values never quoted' },
  ],
  'scripts/subject-sweep.ts': [
    { marker: '[subject-sweep] thread-anchor read failed', count: 1, forms: ['msg = err.message', 'msg = String(err)'], why: 'an operator CLI; a fixed SELECT of the thread anchors, so SQLite text names no row value' },
    { marker: '[subject-sweep] ROLLBACK-MERGE refused', count: 1, forms: ['${r.reason}'], why: 'an operator CLI; the reason is lynox text with ids, or the error of the local SQLite statements and ledger-file writes that reverse a subject merge (subject-merge-runner.ts), all with bound values; no provider call' },
    { marker: '[subject-sweep] MERGE refused', count: 1, forms: ['${r.reason}'], why: 'the same, for the merge itself; it also runs JSON.parse over a table\'s stored schema, whose error quotes column names and types, not row data' },
  ],
  'core/engine.ts': [
    { marker: '[engine] LLM client init failed', count: 1, forms: ['msg = err.message', 'msg = String(err)'], why: 'the SDK client constructors run offline; their errors are lynox or SDK text about the provider setup' },
    { marker: 'could not get its source columns and refuses writes until a restart migrates it', count: 1, forms: ['${f.error}'], why: 'the SQLite text of a failed table-info read or ALTER TABLE ADD COLUMN on the store: it names the table, column or constraint, never a row value; the table name in it is the one the same line already prints' },
    { marker: 'Grant backfill failed', count: 1, forms: ['err.message', 'String(err)'], why: 'backfillGrants and checkFingerprints read the ledger and the vault, no provider' },
    { marker: 'Grant host recompute failed', count: 1, forms: ['err.message', 'String(err)'], why: 'recomputeGrantHosts, the same ledger write as above' },
    { marker: '[lynox:vault-bindings] Migration failed', count: 1, forms: ['err.message', 'String(err)'], why: 'binds vault names to the hosts of stored profiles' },
    { marker: 'ending bulk runs of ended mandates failed', count: 1, forms: ['err.message', 'String(err)'], why: 'the bulk ledger sweep, rows only' },
    { marker: 'startup reap failed', count: 1, forms: ['${String(error)}'], why: 'the agent-memory GC: SQLite deletes; the mirror GC catches its own' },
    { marker: 'RunHistory init failed', count: 1, forms: ['err.message', 'String(err)'], why: 'history.db open, integrity check and migrations: SQLite and fs on the lynox dir' },
    { marker: 'EngineDb init failed', count: 1, forms: ['err.message', 'String(err)'], why: 'engine.db open, integrity check and migrations: SQLite and fs on the lynox dir' },
    { marker: 'verb-graph wiring failed', count: 1, forms: ['err.message', 'String(err)'], why: 'three store constructors over engine.db: SQLite' },
    { marker: 'verb-graph backfill failed', count: 1, forms: ['err.message', 'String(err)'], why: 'legacy row reads and engine.db upserts: SQLite; the manifest parse is guarded and quotes nothing' },
    { marker: 'workflow content-schema migration failed', count: 1, forms: ['err.message', 'String(err)'], why: 'the workflow blob scan and UPDATE: SQLite; a blob that does not parse is skipped, not quoted' },
    { marker: 'ThreadStore init failed', count: 1, forms: ['err.message', 'String(err)'], why: 'a module import; the constructor only keeps the handle' },
    { marker: 'model-provenance backfill failed', count: 1, forms: ['err.message', 'String(err)'], why: 'a thread SELECT and UPDATEs by id: SQLite' },
    { marker: 'PromptStore init failed', count: 1, forms: ['err.message', 'String(err)'], why: 'prompt expiry UPDATEs: SQLite; the mandate sweep catches its own' },
    { marker: 'RunRegistry init failed', count: 1, forms: ['err.message', 'String(err)'], why: 'a run-status UPDATE: SQLite' },
    { marker: 'run-history sweep failed', count: 1, forms: ['err.message', 'String(err)'], why: 'a run-status UPDATE: SQLite' },
    { marker: 'pipeline-run sweep failed', count: 1, forms: ['err.message', 'String(err)'], why: 'a pipeline-run status UPDATE: SQLite' },
    { marker: 'run-claim sweep failed', count: 1, forms: ['err.message', 'String(err)'], why: 'a claim DELETE: SQLite' },
    { marker: 'RunBufferManager init failed', count: 1, forms: ['err.message', 'String(err)'], why: 'a module import and an in-memory constructor' },
    { marker: 'RunExecutor init failed', count: 1, forms: ['err.message', 'String(err)'], why: 'a module import and an in-memory constructor' },
    { marker: 'Security audit trail unavailable', count: 1, forms: ['err.message', 'String(err)'], why: 'its own history.db connection and table: SQLite and fs' },
    { marker: 'durable-memory wiring failed', count: 1, forms: ['err.message', 'String(err)'], why: 'module imports and store constructors over engine.db; the seed backfill catches its own' },
    { marker: 'Failed to wire pipeline-mode lookup', count: 1, forms: ['err'], why: 'a failed import of a lynox module' },
    { marker: 'DataStore init failed', count: 1, forms: ['err.message', 'String(err)'], why: 'datastore.db open, drops of fixed CRM names, ALTERs that catch their own: SQLite; the tool registration throws lynox registry text' },
    { marker: 'ArtifactStore init failed', count: 1, forms: ['err.message', 'String(err)'], why: 'fs errno on the artifacts dir; the index parse is guarded' },
    { marker: 'Brave Search init failed', count: 1, forms: ['err.message', 'String(err)'], why: 'the Brave provider constructor runs offline; its errors are fixed lynox text about the key shape, never the key' },
    { marker: 'SearXNG init failed', count: 2, forms: ['err.message', 'String(err)', 'err.message', 'String(err)'], why: 'lynox literals about the operator-set URL; the health probe catches its own; the second is the tool registration when Brave did not land, a module import' },
    { marker: 'DuckDuckGo fallback init failed', count: 1, forms: ['err.message', 'String(err)'], why: 'a module import, a constructor and a tool registration' },
    { marker: 'context-scoping tool wiring failed', count: 1, forms: ['err.message', 'String(err)'], why: 'module imports, store constructors over engine.db and tool registration; the ledger prune catches its own' },
    { marker: 'wire snapshot prune failed', count: 1, forms: ['err.message', 'String(err)'], why: 'a DELETE by capture time' },
  ],
  'server/http-api.ts': [
    { marker: 'push notifications unavailable', count: 1, forms: ['detail = err.message', 'detail = String(err)'], why: 'the push channel constructor: fs on the data dir, the VAPID key read whose parse is guarded, the library check of the key lengths and the subject, the SQLite open' },
    { marker: 'are stored, but what this engine learned about them could not be recorded', count: 1, forms: ['${saved.reason}'], why: 'saved.reason is a refusal api-store builds from profile ids, vault names, hosts and file names; no error text enters it' },
    { marker: 'mandate end not recorded', count: 1, forms: ['err.message', 'String(err)'], why: 'an INSERT with bound values; the plan-pause listener reports through processErrorText' },
    { marker: 'stopping the run of deleted schedule', count: 1, forms: ['err.message', 'String(err)'], why: 'map lookups and an abort; nothing that throws carries run text' },
    { marker: 'Grant for the credential write to', count: 1, forms: ['err.message', 'String(err)'], why: 'secretWritten mints a grant locally after the vault write' },
    { marker: 'TLS setup failed', count: 1, forms: ['err.message', 'String(err)'], why: 'fs errno on the env-set cert and key paths, or the TLS code for a PEM it cannot load; no key material is quoted' },
    { marker: 'migration: a request to the target', count: 1, forms: ['unsent = err.message'], why: 'unsent is a boolean from startsWith; the line prints only the error name' },
  ],
  'tools/builtin/http.ts': [
    { marker: 'api_setup did not load', count: 1, forms: ['err.message', 'String(err)'], why: 'a failed dynamic import of a lynox module; a store connection never renews here' },
  ],
  'core/engine-init.ts': [
    { marker: 'Agent memory init failed', count: 1, forms: ['getErrorMessage(err)'], why: 'agent-memory.db open and schema, store constructors: SQLite and fs on the lynox dir' },
  ],
  'egress-proxy/main.ts': [
    { marker: '[egress-proxy] fatal', count: 1, forms: ['err.message', 'String(err)'], why: 'start-up only: env and interface checks in lynox literals (an operator-set deny entry at most) and the listen errno with the bind address' },
  ],
  'egress-proxy/server.ts': [
    { marker: 'deny cred=', count: 1, forms: ['${reason}'], why: 'reason is a DenialReason literal and detail is empty or a fixed pickAddress text; the host is bounded by hostForLog or targetForLog, which still write up to two labels of a host the run chose and an IPv4 address whole' },
  ],
  'integrations/google/google-auth.ts': [
    { marker: 'Google token-change hook failed', count: 1, forms: ['${reason}', 'err.message', 'String(err)'], why: 'the engine hook writes the google connection row: SQLite; its parse of the stored row is guarded' },
    { marker: 'Google grant mint failed', count: 1, forms: ['${request.reason}'], why: 'request.reason is a GoogleMintRequest literal (consent or scope-change); the error itself goes through processErrorText' },
  ],
  'core/google-epochs.ts': [
    { marker: 'of the Google connection is not recorded', count: 2, forms: ['${cause}', '${cause}'], why: 'cause is a GoogleRemovalCause literal; the error itself goes through processErrorText, or is the lynox text for a missing engine.db' },
    { marker: 'it gets a new epoch', count: 1, forms: ["${earlier.cause ?? 'cause unknown'}"], why: 'earlier.cause is a record cause read from engine.db, one of the literals its CHECK allows; the epoch id is a UUID' },
  ],
  'core/bulk-ledger.ts': [
    { marker: 'the target lock refuses it (cause:', count: 1, forms: ['${lock.cause}'], why: 'lock.cause is a ContainedTargetCause literal from runTargetLock; the rest is the run id, a UUID, and lynox text' },
  ],
  'core/connection-erasure.ts': [
    { marker: 'it closes nothing', count: 1, forms: ['${cause}'], why: 'cause is a ConnectionRecordCause literal; the rest is a record id and lynox text' },
  ],
  'integrations/push/web-push-channel.ts': [
    { marker: 'access grant could not be checked', count: 1, forms: ['err.message', 'String(err)'], why: 'a SQLite SELECT of the mandate end by id' },
  ],
  'integrations/microsoft/microsoft-auth.ts': [
    { marker: 'Microsoft token-change hook failed', count: 1, forms: ['${reason}'], why: 'reason is a MicrosoftTokenChangeReason literal; the error itself goes through processErrorText' },
  ],
  'core/cp-trail.ts': [
    { marker: 'row not written and not kept (request', count: 1, forms: ['err.message', 'String(err)'], why: 'the audit row INSERT into history.db: SQLite with bound values, or the lynox literal for a missing audit log' },
    { marker: 'kept in memory until a later row can be', count: 1, forms: ['why = err.message', 'why = String(err)'], why: 'the same INSERT, for a row that is kept' },
  ],
  'core/engine-db.ts': [
    { marker: 'Engine database corrupted', count: 1, forms: ['msg = err.message', 'msg = String(err)'], why: 'the open and integrity check of engine.db: SQLite names the file state, pages or index entries, never a row value' },
  ],
  'core/escalation.ts': [
    { marker: '[escalation] recording the delivery failed', count: 1, forms: ['detail = err.message', 'detail = String(err)'], why: 'the notify never rejects, and the reporter the engine hands in catches its own and its hooks errors; nothing that reaches here carries run text' },
  ],
  'core/speak/mistral-voxtral-tts.ts': [
    { marker: '[voxtral-tts]', count: 1, forms: ['detail = body'], why: 'the provider body is in the line only while the process holds no exact connection (isErrorTextReducedForProcess)' },
  ],
  'integrations/inbox/bootstrap.ts': [
    { marker: 'RunHistory bridge failed', count: 2, forms: ['msg = err.message', 'msg = String(err)', 'msg = err.message', 'msg = String(err)'], why: 'the run insert and update of the classifier\'s usage: SQLite with bound values' },
  ],
  'integrations/mail/send-core.ts': [
    { marker: 'recordSentMail failed', count: 1, forms: ['msg = err.message', 'msg = String(err)'], why: 'the sent-mail INSERT into the state db: SQLite with bound values' },
  ],
  'shell-sidecar/exec-daemon.ts': [
    { marker: '[exec-daemon] fatal', count: 1, forms: ['err.message', 'String(err)'], why: 'start-up only: uid, pid and env checks in lynox literals, fs errno on fixed paths, a count of left calls; never a name a pool uid chose' },
    { marker: 'QUARANTINE ', count: 1, forms: ['${reason}'], why: 'release.ts text in lynox literals (uid, counts, residue grouped by directory) or the errno of a readdir of the fixed calls and queue dirs; the as-uid run never rejects' },
  ],
};

/** The judgements whose marker does not match exactly `count` raw sinks of their file, or whose sinks print other raw forms than `forms`. */
function staleJudgements(sinksOf: (file: string) => RawSink[], judged: typeof JUDGED_SINKS): string[] {
  return Object.entries(judged).flatMap(([file, entries]) => {
    const sinks = sinksOf(file);
    return entries.flatMap((j) => {
      const matched = sinks.filter((s) => s.call.includes(j.marker));
      if (matched.length !== j.count) return [`${file}: "${j.marker}" matches ${String(matched.length)} raw sinks, judged ${String(j.count)}`];
      // The forms a judgement was made for, in source order: a form added to, dropped from or
      // changed in a judged call is a line the `why` was not written for.
      const forms = matched.flatMap((s) => s.forms);
      if (JSON.stringify(forms) !== JSON.stringify(j.forms)) return [`${file}: "${j.marker}" prints ${JSON.stringify(forms)}, judged for ${JSON.stringify(j.forms)}`];
      return [];
    });
  });
}

it('names a judgement whose sink moved away or multiplied', () => {
  const src = 'process.stderr.write(`[a] one: ${err.message}\\n`);\nprocess.stderr.write(`[a] one: ${String(err)}\\n`);\nprocess.stderr.write(`[a] plain\\n`);';
  const of = (): RawSink[] => rawSinks('a.ts', src);
  const forms = ['err.message', '${String(err)}'];
  expect(staleJudgements(of, { 'a.ts': [{ marker: '[a] one', count: 2, forms, why: '' }] })).toEqual([]);
  expect(staleJudgements(of, { 'a.ts': [{ marker: '[a] one', count: 1, forms, why: '' }] })).toEqual(['a.ts: "[a] one" matches 2 raw sinks, judged 1']);
  // A marker on a call that is no raw sink judges nothing.
  expect(staleJudgements(of, { 'a.ts': [{ marker: '[a] plain', count: 1, forms: [], why: '' }] })).toEqual(['a.ts: "[a] plain" matches 0 raw sinks, judged 1']);
});

it('names a judged call that prints another raw form, though its marker and count hold', () => {
  const judged = { 'p.ts': [{ marker: 'deny cred=', count: 1, forms: ['${reason}'], why: '' }] };
  const was = 'process.stderr.write(`deny cred=${cred} ${reason} ${detail}\\n`);';
  expect(staleJudgements(() => rawSinks('p.ts', was), judged)).toEqual([]);
  // The detail of the same line turned into the error's own text: one sink, the marker once.
  const now = 'process.stderr.write(`deny cred=${cred} ${reason} ${err.message}\\n`);';
  expect(rawSinks('p.ts', now)).toHaveLength(1);
  expect(staleJudgements(() => rawSinks('p.ts', now), judged)).toEqual(['p.ts: "deny cred=" prints ["${reason}","err.message"], judged for ["${reason}"]']);
  // The same through a name declared with it, and a form swapped for another.
  const alias = 'const d = err.message;\nprocess.stderr.write(`deny cred=${cred} ${reason} ${d}\\n`);';
  expect(staleJudgements(() => rawSinks('p.ts', alias), judged)).toEqual(['p.ts: "deny cred=" prints ["${reason}","d = err.message"], judged for ["${reason}"]']);
  const swapped = 'process.stderr.write(`deny cred=${cred} ${String(err)}\\n`);';
  expect(staleJudgements(() => rawSinks('p.ts', swapped), judged)).toEqual(['p.ts: "deny cred=" prints ["${String(err)}"], judged for ["${reason}"]']);
});

it('pins every raw form a printed name was declared with, not only its first', () => {
  const msg = 'const msg = err instanceof Error ? err.message : String(err);';
  const judged = { 'q.ts': [{ marker: 'sweep failed', count: 1, forms: ['msg = err.message', 'msg = String(err)'], why: '' }] };
  const was = `${msg}\nprocess.stderr.write(\`sweep failed: \${msg}\\n\`);`;
  expect(staleJudgements(() => rawSinks('q.ts', was), judged)).toEqual([]);
  // The declaration gains a response body after its first form; the call and its marker stay.
  const now = 'const msg = `${err instanceof Error ? err.message : String(err)} ${responseText}`;\nprocess.stderr.write(`sweep failed: ${msg}\\n`);';
  expect(rawSinks('q.ts', now).map((s) => s.form)).toEqual(['msg = err.message']);
  expect(staleJudgements(() => rawSinks('q.ts', now), judged)).toEqual(['q.ts: "sweep failed" prints ["msg = err.message","msg = String(err)","msg = responseText"], judged for ["msg = err.message","msg = String(err)"]']);
});

/** Raw sinks per file as of this change. A rise fails (a new sink); a drop asks to lower it here. */
const FROZEN: Record<string, number> = {
  'core/api-store.ts': 6,
  'core/bulk-ledger.ts': 1,
  'core/config.ts': 1,
  'core/connection-erasure.ts': 1,
  'core/cp-trail.ts': 2,
  'core/crm.ts': 1,
  'core/engine-db.ts': 1,
  'core/engine-init.ts': 1,
  'core/engine.ts': 32,
  'core/escalation.ts': 1,
  'core/google-epochs.ts': 3,
  'core/knowledge-layer.ts': 8,
  'core/knowledge-store.ts': 2,
  'core/llm-wire-rules.ts': 1,
  'core/managed-hook.ts': 4,
  'core/memory-graph-store.ts': 1,
  'core/mistral-health-check.ts': 1,
  'core/onboarding-promotion.ts': 2,
  'core/retrieval-engine.ts': 1,
  'core/run-history.ts': 2,
  'core/speak/mistral-voxtral-tts.ts': 1,
  'core/transcribe/mistral-voxtral.ts': 2,
  'core/wire-capture.ts': 2,
  'core/worker-loop.ts': 10,
  'core/workflow-questions.ts': 4,
  'egress-proxy/main.ts': 1,
  'egress-proxy/server.ts': 1,
  'integrations/google/google-auth.ts': 2,
  'integrations/inbox/bootstrap.ts': 2,
  'integrations/mail/send-core.ts': 1,
  'integrations/microsoft/microsoft-auth.ts': 1,
  'integrations/push/web-push-channel.ts': 1,
  'scripts/subject-sweep.ts': 3,
  'server/http-api.ts': 7,
  'shell-sidecar/exec-daemon.ts': 2,
  'tools/builtin/http.ts': 1,
};

/**
 * One entry per file whose count rose above FROZEN. The census counts per file and has no
 * key for a single sink, so it cannot say WHICH line is new: it states the count, the frozen
 * count and the difference, then lists every hit of that file. Without the difference, one new
 * sink in a file with ten frozen ones read as eleven new ones.
 */
function risingReport(found: Record<string, string[]>, frozen: Record<string, number>): string[] {
  return Object.keys(found)
    .filter((f) => found[f]!.length > (frozen[f] ?? 0))
    .map((f) => {
      const n = found[f]!.length;
      const m = frozen[f] ?? 0;
      return [`${f}: found ${String(n)}, frozen ${String(m)} (+${String(n - m)}); the new sink is among these lines:`,
        ...found[f]!.map((h) => `  ${h}`)].join('\n');
    });
}

it('reports a rising file with its count, its frozen count and the difference', () => {
  const found = { 'a.ts': ['a.ts:3  err.message', 'a.ts:9  String(e)', 'a.ts:12  err'], 'b.ts': ['b.ts:1  err'] };
  expect(risingReport(found, { 'a.ts': 2, 'b.ts': 1 })).toEqual([
    'a.ts: found 3, frozen 2 (+1); the new sink is among these lines:\n  a.ts:3  err.message\n  a.ts:9  String(e)\n  a.ts:12  err',
  ]);
  // A file below its frozen count is not a rise; the equality check below reports it.
  expect(risingReport({ 'd.ts': ['d.ts:1  err'] }, { 'd.ts': 2 })).toEqual([]);
  // A file the census has never seen counts from zero.
  expect(risingReport({ 'c.ts': ['c.ts:4  err'] }, {})).toEqual([
    'c.ts: found 1, frozen 0 (+1); the new sink is among these lines:\n  c.ts:4  err',
  ]);
});

it('sees every raw form it claims to see, and lets errorText through', () => {
  const src = [
    'process.stderr.write(`a ${err.message}\\n`);',
    'process.stderr.write(`b ${err instanceof Error ? err.message : String(err)}\\n`);',
    'process.stderr.write(`c ${String(reason)}\\n`);',
    'process.stderr.write(`d ${error}\\n`);',
    'process.stderr.write(`e ${body.slice(0, 300)}\\n`);',
    'process.stderr.write(`f ${getErrorMessage(err)}\\n`);',
    'process.stderr.write(`f2 ${errorText(err, false)}\\n`);',
    'console.error(err);',
    "console.warn('g', fetchErr);",
    "console.log('h', e.stack);",
    'process.stderr.write(`i ${f.error}\\n`);',
    "console.error('j', result.reason);",
    'process.stderr.write(`k ${res?.error}\\n`);',
    'process.stderr.write(`l ${String(f.error)}\\n`);',
    'process.stderr.write(`m ${f.error!}\\n`);',
    'process.stderr.write(`n ${(f.error as string)}\\n`);',
    "process.stderr.write(`o ${result.error ?? 'unknown'}\\n`);",
    "process.stderr.write(`p ${f['error']}\\n`);",
    "console.error('q', { error: err });",
    "console.error('r', { err });",
    'process.stderr.write(`s ${JSON.stringify(err)}\\n`);',
    "console.warn('t', err as Error);",
    'process.stderr.write(`v ${(f.error satisfies string)}\\n`);',
    'process.stderr.write(`w ${<string>f.error}\\n`);',
    "console.error('x', { err } as const);",
    'process.stderr.write(`u ${note || reason}\\n`);',
    'process.stderr.write(`ok ${f.errorCount}\\n`);',
    "process.stderr.write(`ok ${f['errorCount']}\\n`);",
    'process.stderr.write(`ok ${count ?? 0}\\n`);',
    "console.error('ok', { count: n });",
    'process.stderr.write(`ok ${JSON.stringify(payload)}\\n`);',
    'process.stderr.write(`ok ${errorText(err, reduce)}\\n`);',
    "console.error('ok', errorText(err, true));",
    "process.stderr.write('ok plain\\n');",
    'process.stderr.write(`ok ${processErrorText(err)}\\n`);',
  ].join('\n');
  expect(census('probe.ts', src).map((l) => l.split(':')[1]?.split(' ')[0])).toEqual(['1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12', '13', '14', '15', '16', '17', '18', '19', '20', '21', '22', '23', '24', '25', '26']);
});

it('sees a name declared with a raw form, also inside a call, and a logger handed in; a shadowing name is no alias', () => {
  const src = [
    'const msg = err.message;',
    'process.stderr.write(`a ${msg}\\n`);',
    'deps.log(`b ${err.message}`);',
    'this.warn(`c ${String(err)}`);',
    'function f(msg: string) { process.stderr.write(`ok ${msg}\\n`); }',
    "{ const note = 'fixed'; process.stderr.write(`ok ${note}\\n`); }",
    "const detail = err instanceof Error ? err.message : String(err); console.warn('d', detail);",
    'const again = msg; process.stderr.write(`ok ${again}\\n`);',
    "const later = msg; console.warn('ok', later);",
    'log.record(`ok ${err.message}`);',
    'inputs.log(`ok ${errorText(err, true)}`);',
    'notes.warn(`e ${getErrorMessage(err)}`);',
    "function g() { const msg = 'x'; process.stderr.write(`ok ${msg}\\n`); }",
    'this.log(`f ${(msg)}`);',
    'process.stderr.write(`g ${mask(msg)}\\n`);',
    'try { run(); } catch (msg) { process.stderr.write(`ok ${msg}\\n`); }',
    'for (const msg of list) process.stderr.write(`ok ${msg}\\n`);',
    'process.stderr.write(`ok ${obj.msg}\\n`);',
    'process.stderr.write(msg);',
    "const res = await fetch(url, { body: payload }); process.stderr.write(`ok ${res.status}\\n`);",
    'process.stderr.write(`h ${msg.slice(0, 80)}\\n`);',
    'process.stderr.write(`i ${result.body}\\n`);',
    'process.stderr.write(`ok ${JSON.stringify({ body: 1 })}\\n`);',
    'process.stderr.write(`ok ${msg.length}\\n`);',
    'const detail2 = err; process.stderr.write(`j ${detail2}\\n`);',
    'const failure = f.error; process.stderr.write(`k ${failure}\\n`);',
    'const named = err.name; process.stderr.write(`ok ${named}\\n`);',
  ].join('\n');
  expect(census('probe.ts', src).map((l) => l.split(':')[1]?.split(' ')[0])).toEqual(['2', '3', '4', '7', '12', '14', '15', '19', '21', '22', '25', '26']);
});

// Parses every source file under src/ with the TypeScript compiler. Under coverage in CI this test
// took 7–10 s in November 2026 and twice ran past the 10 s default (once at 10.4 s): it failed on
// time, not on what it checks. 30 s leaves about three times its usual time.
const SCAN_TIMEOUT_MS = 30_000;
it('no sink writes raw error text beyond the frozen census', ({ task }) => {
  // The ceiling below is this test's own, not the 10 s default it outgrew.
  expect(task.timeout).toBe(SCAN_TIMEOUT_MS);
  const found: Record<string, string[]> = {};
  for (const file of sourceFiles(SRC)) {
    const rel = relative(SRC, file);
    const hits = census(rel, readFileSync(file, 'utf8'));
    if (hits.length > 0) found[rel] = hits;
  }
  const counts = Object.fromEntries(Object.entries(found).map(([f, h]) => [f, h.length]));
  expect(risingReport(found, FROZEN), 'a new sink writes an error\'s own text: route it through errorText(err, errorTextReduced(...)) from error-egress.ts').toEqual([]);
  expect(counts, 'the census dropped: lower FROZEN to match').toEqual(FROZEN);
  for (const f of JUDGED) expect(FROZEN[f], `${f} is judged but not frozen`).toBeGreaterThan(0);
  const sinksOf = (file: string): RawSink[] => rawSinks(file, readFileSync(join(SRC, file), 'utf8'));
  expect(staleJudgements(sinksOf, JUDGED_SINKS), 'a judged sink moved or changed: judge it again').toEqual([]);
  // The egress proxy is its own process and holds no exact marker, so processErrorText cannot
  // reduce its lines there: each of its raw sinks is judged, none is only frozen.
  const proxyUnjudged = Object.keys(found).filter((f) => f.startsWith('egress-proxy/'))
    .flatMap((f) => sinksOf(f).filter((s) => !(JUDGED_SINKS[f] ?? []).some((j) => s.call.includes(j.marker))).map((s) => `${f}: ${s.call.slice(0, 80)}`));
  expect(proxyUnjudged, 'an egress proxy sink is frozen but not judged').toEqual([]);
}, SCAN_TIMEOUT_MS);
