/**
 * Census of the log lines that print a value which can be run text without being an error: a
 * path, a name, a title, a body, a diff. The error census (`error-egress-census.test.ts`) sees
 * only the forms of an error; a line like the write_file diff preview printed what a run wrote
 * and passed it. Here every stderr, stdout, console or logger call that prints such a value is
 * held to a judgement: why its value is no text a run read or wrote, or under which condition it
 * is printed. A new one fails until someone judges it.
 *
 * The census is by FORM: it sees an identifier, a property or a string-keyed read named in
 * `RUNISH`, also as the receiver of a method (`title.slice(0, 50)`), and the calls in `RUN_CALLS`;
 * nowhere else. A value under another name passes, and so does one joined in before the call
 * (`const line = path + …`). Of an error it skips only the field that names its kind (`err.name`);
 * an error is any receiver named in `ERRISH`, so an entry named `e` has its `.name` skipped too.
 * The wrappers in `SANCTIONED` decide themselves what they print and are not read into; each
 * carries its own judgement. A judgement holds while its marker matches exactly `count`
 * calls and those calls print exactly `forms`; it does NOT see a change in where the value comes
 * from, nor under which condition the line is printed.
 */
import { describe, expect, it } from 'vitest';
import ts from 'typescript';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const SRC = join(import.meta.dirname, '..');
const ERRISH = /^(err|e|error|reason|cause|ex|exc|[a-z]+(Err|Error))$/;
const LOGGER_CALLEE = /^((this\.)?(deps|inputs|notes|opts|options|logger)\.)?(log|warn|error)$|^this\.(log|warn)$|^(this\.)?logger\.(error|warn|info|debug|log)$/;
/** Names whose value can be what a run, a model or a store wrote. */
const RUNISH = /^(path|filePath|filepath|relPath|absPath|fileName|filename|file|title|text|content|contents|prompt|query|url|href|input|output|description|subject|body|diff|preview|command|cmd|args|argv|value|label|summary|question|answer|task|taskText|snippet|excerpt|name|toolName|collection|table|selector|transcript|reply|response|result|payload|params|data|record|row|entry)$/;
/** Calls that render a value whole. */
const RUN_CALLS = /^(renderDiffHunks|inspect|util\.inspect)$/;
/**
 * Wrappers that decide what they print, so a line through one is not read into. Each is a
 * judgement like those below: what it prints, and when.
 */
const SANCTIONED: Record<string, string> = {
  errorText: "an error as class and status, or its text, as the caller's reduce flag says (`error-egress.ts`); `errorText(err, false)` is the error census's",
  reducedErrorText: 'an error as class and status, or the fixed text lynox wrote into a FixedTextError',
  processErrorText: 'an error as class and status while the process holds an exact connection, else its text',
  scheduleInLog: "a schedule by its id while the process holds an exact connection, else its title and id: a title printed then can still name what a run read, and no erasure reaches the log",
  'this.#planInLog': "the worker's name for a plan: its id alone while an erasure records the plan or its record cannot be read, else as scheduleInLog names it",
  tableInLog: "the literal 'a table' when the caller reduces, else the table's name",
  hostForLog: 'a host the egress proxy saw: whole when the credential names it or it is an IPv4 literal, else its last two labels, long ones replaced, and the count of the rest',
  targetForLog: 'the scheme (for an absolute URL) and the host of a refused target, the host through hostForLog, or that it could not be read; never a user part, a port or a path',
};
/** The field of an error that names its kind, not its text; any other run-text field of an error counts. */
const ERROR_KIND_FIELD = /^name$/;

function isSink(call: ts.CallExpression): boolean {
  const callee = call.expression.getText();
  return callee === 'process.stderr.write' || callee === 'process.stdout.write'
    || /^console\.(error|warn|log|info|debug)$/.test(callee) || LOGGER_CALLEE.test(callee);
}

/** Is `node` the function a call calls? */
function isCallee(node: ts.Node): boolean {
  return ts.isCallExpression(node.parent) && node.parent.expression === node;
}

/**
 * A field read off `node` that prints the field, not `node`: `path.length`, `row['id']`. A method
 * called on it (`title.slice(0, 50)`, `body.trim()`) prints `node`'s text, and is not one.
 */
function isFieldReadOf(node: ts.Node): boolean {
  const p = node.parent;
  if (ts.isPropertyAccessExpression(p) && p.expression === node) return !isCallee(p);
  if (ts.isElementAccessExpression(p) && p.expression === node) return ts.isStringLiteralLike(p.argumentExpression) && !isCallee(p);
  return false;
}

/** A field `field` read off `receiver` that is an error's kind (`err.name`), not run text. */
function isErrorKind(receiver: ts.Expression, field: string): boolean {
  return ts.isIdentifier(receiver) && ERRISH.test(receiver.text) && ERROR_KIND_FIELD.test(field);
}

/** The run-text forms in `node`, in source order: `name`, `.name` for a property, `['name']` for a keyed read, `call()`. */
function forms(node: ts.Node, out: string[]): void {
  if (ts.isCallExpression(node)) {
    const callee = node.expression.getText();
    if (Object.hasOwn(SANCTIONED, callee)) return;
    if (RUN_CALLS.test(callee)) { out.push(`${callee}()`); return; }
  }
  if (ts.isPropertyAccessExpression(node) && !isCallee(node) && RUNISH.test(node.name.text) && !isErrorKind(node.expression, node.name.text)) {
    out.push(`.${node.name.text}`);
    return;
  }
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) && !isCallee(node)
    && RUNISH.test(node.argumentExpression.text) && !isErrorKind(node.expression, node.argumentExpression.text)) {
    out.push(`['${node.argumentExpression.text}']`);
    return;
  }
  if (ts.isIdentifier(node)) {
    const p = node.parent;
    const nameOnly = (ts.isPropertyAccessExpression(p) && p.name === node) || isCallee(node)
      || (ts.isPropertyAssignment(p) && p.name === node) || isFieldReadOf(node);
    if (!nameOnly && RUNISH.test(node.text)) out.push(node.text);
  }
  node.forEachChild((child) => { forms(child, out); });
}

interface RunSink { line: number; forms: string[]; call: string }

function runSinks(fileName: string, text: string): RunSink[] {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const out: RunSink[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && isSink(node)) {
      const found: string[] = [];
      for (const arg of node.arguments) forms(arg, found);
      if (found.length > 0) out.push({ line: sf.getLineAndCharacterOfPosition(node.getStart()).line + 1, forms: found, call: node.getText() });
    }
    node.forEachChild(visit);
  };
  visit(sf);
  return out;
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return sourceFiles(p);
    return p.endsWith('.ts') && !p.endsWith('.test.ts') && !p.endsWith('.d.ts') ? [p] : [];
  });
}

/** Whole files judged: operator command-line tools, whose output goes to the operator's terminal, not the engine's log. */
const JUDGED_FILES: Record<string, string> = {
  'scripts/data-dir-sweep.ts': 'an operator CLI: it prints the names and sizes of the data directory entries to the terminal it runs in',
  'scripts/export-archive.ts': 'an operator CLI: it prints where the archive it wrote lies',
  'scripts/subject-sweep.ts': 'an operator CLI: it prints subject names and ids of the sweep it runs to the terminal it runs in',
};

/**
 * Single calls judged. `marker` is a literal of the call and must match exactly `count` calls of
 * the file that print run-text forms; `forms` are what those calls print, in source order.
 */
const JUDGED: Record<string, { marker: string; count: number; forms: string[]; why: string }[]> = {
  'core/agent.ts': [
    { marker: 'renderDiffHunks(existing, updated)', count: 1, forms: ['renderDiffHunks()'], why: 'the diff preview of a file write: printed only while the process holds no exact connection (isErrorTextReducedForProcess), where no erasure needs to reach it' },
    { marker: 'No diff preview:', count: 1, forms: ['.path'], why: 'the same preview\'s line for a file too large to read, under the same condition' },
  ],
  'core/api-store.ts': [
    { marker: '${file}', count: 9, forms: Array.of('file', 'file', 'file', 'file', 'file', 'file', 'file', 'file', 'file'), why: 'a file name in the API profile directory: the profile id a connection was saved under, or a file the operator put there' },
    { marker: 'Import waits — could not read ${JSON.stringify(file)}', count: 1, forms: ['file'], why: 'the same file name, escaped' },
    { marker: 'is an entry the cleanup could not put back under its name', count: 1, forms: ['file'], why: 'a quarantine name the cleanup gave, escaped' },
    { marker: 'Skipping ${JSON.stringify(file)} on import: the connection with its id was removed', count: 1, forms: ['file'], why: 'the same file name, escaped' },
  ],
  'core/backup.ts': [
    { marker: 'Pre-update backup created', count: 1, forms: ['.path'], why: 'the directory the backup wrote, named by lynox from the time' },
    { marker: 'left out of the list', count: 1, forms: ['.name'], why: 'a directory name in the backup directory: one lynox named, or one the operator put there' },
  ],
  'core/config.ts': [
    { marker: '${filePath}', count: 2, forms: ['filePath', 'filePath'], why: 'the path of a config file lynox reads from its own directory or the working directory' },
  ],
  'core/graph-export.ts': [
    { marker: 'knowledge graph marked incomplete', count: 2, forms: ['label', 'label'], why: 'the label of a knowledge-graph table, a literal of the caller' },
  ],
  'core/mistral-health-check.ts': [
    { marker: 'Mistral /v1/models returned HTTP', count: 1, forms: ['.body'], why: 'the answer to the boot-time GET of the model list, which sends no run data' },
  ],
  'core/notification-router.ts': [
    { marker: 'channel "${ch.name}"', count: 2, forms: ['.name', '.name'], why: 'the name of a notification channel lynox registers' },
  ],
  'core/plugins.ts': [
    { marker: 'Plugin "${', count: 7, forms: ['name', 'name', '.name', 'name', '.name', 'name', '.name', '.name', '.name'], why: 'the name of a plugin the operator installed, and of the tools it declares' },
  ],
  'core/secret-vault.ts': [
    { marker: 'failed to decrypt secret', count: 1, forms: ['name'], why: 'the name of a vault entry, never its value' },
    { marker: 'Vault: kept ${path}', count: 1, forms: ['path'], why: 'the path of the legacy secrets file in the lynox directory' },
    { marker: 'skipping undecryptable secret', count: 1, forms: ['.name'], why: 'the name of a vault entry, never its value' },
  ],
  'core/speak/index.ts': [
    { marker: 'catalogue speaks', count: 1, forms: ['.name'], why: 'the name of the speech provider; the language beside it is a checked language tag' },
  ],
  'core/transcribe/mistral-voxtral.ts': [
    { marker: '[voxtral] ${String(res.status)}', count: 1, forms: ['body'], why: "the provider's answer to a failed transcription, whose input is the user's audio, never a store read; the error census judges the same file" },
  ],
  'core/thread-erasure.ts': [
    { marker: 'of deleted thread ${row.id.slice(0, 8)} failed again', count: 1, forms: ['name'], why: 'the name of a registered sink, a lynox literal' },
  ],
  'egress-proxy/server.ts': [
    { marker: 'register cred=', count: 1, forms: ['.value', '.value', '.value'], why: 'the size of a host set and a lifetime in seconds' },
  ],
  'integrations/google/google-auth.ts': [
    { marker: 'Service account key file has loose permissions', count: 1, forms: ['path'], why: 'the path of the service account key file the operator configured' },
  ],
  'integrations/inbox/classifier/queue.ts': [
    { marker: 'callback threw', count: 1, forms: ['label'], why: 'the name of a queue callback, a literal of the caller' },
  ],
  'integrations/search/daily-quota.ts': [
    { marker: 'NOTICE[answer]', count: 1, forms: ['answer'], why: 'a key of the fixed NOTICE table, limit or unavailable: lynox\'s own text and the bound' },
  ],
  'integrations/search/search-probe.ts': [
    { marker: 'search probe:', count: 3, forms: ['.name', '.name', '.name'], why: 'the name of the search provider' },
  ],
  'integrations/search/search-provider.ts': [
    { marker: 'search failed (', count: 1, forms: ['.name', '.name'], why: 'the names of the two search providers' },
  ],
  'server/http-api.ts': [
    { marker: '${method} ${url} ${status}', count: 1, forms: ['url'], why: 'the request URL through requestLogUrl: every query value, addresses, CRM contacts, DataStore table names and webhook tokens replaced; other path segments are kept as sent' },
    { marker: 'droppedAllowedOriginWarning(entry)', count: 1, forms: ['entry'], why: 'an allowed-origin entry of the operator\'s configuration' },
    { marker: 'failed, the sweep tries again', count: 1, forms: ['.name'], why: 'the name of a registered sink, a lynox literal' },
    { marker: 'Grant for the credential write to', count: 1, forms: ['name'], why: 'the name of a vault entry, never its value' },
    { marker: 'not readable under the read rule', count: 1, forms: ['table'], why: 'contacts or deals, the CRM table the export walks' },
  ],
};

/** Every call that prints a run-text form and has no judgement, and every judgement that no longer matches. */
function unjudged(sinksOf: (file: string) => RunSink[], files: readonly string[], judged: typeof JUDGED, judgedFiles: typeof JUDGED_FILES): string[] {
  const out: string[] = [];
  for (const file of files) {
    if (judgedFiles[file] !== undefined) continue;
    const entries = judged[file] ?? [];
    for (const s of sinksOf(file)) {
      if (!entries.some((j) => s.call.includes(j.marker))) out.push(`${file}:${String(s.line)} prints ${JSON.stringify(s.forms)}: ${s.call.slice(0, 100)}`);
    }
  }
  for (const [file, entries] of Object.entries(judged)) {
    const sinks = sinksOf(file);
    for (const j of entries) {
      const matched = sinks.filter((s) => s.call.includes(j.marker));
      if (matched.length !== j.count) { out.push(`${file}: "${j.marker}" matches ${String(matched.length)} calls, judged ${String(j.count)}`); continue; }
      const printed = matched.flatMap((s) => s.forms);
      if (JSON.stringify(printed) !== JSON.stringify(j.forms)) out.push(`${file}: "${j.marker}" prints ${JSON.stringify(printed)}, judged for ${JSON.stringify(j.forms)}`);
    }
  }
  return out;
}

describe('log lines that print run text without being an error', () => {
  it('sees the forms it claims to see, and lets the sanctioned wrappers and an error\'s name through', () => {
    const src = [
      'process.stderr.write(`a ${path}\\n`);',
      'console.warn(`b ${task.title}`);',
      'process.stderr.write(`\\n${renderDiffHunks(before, after)}`);',
      'deps.log(`c ${input.content}`);',
      'process.stdout.write(`d ${String(name)}\\n`);',
      "console.error('e', body);",
      'this.log(`f ${JSON.stringify(payload)}`);',
      'process.stderr.write(`ok ${scheduleInLog(task.title, task.id)}\\n`);',
      'process.stderr.write(`ok ${tableInLog(f.collection, reduced)}\\n`);',
      'process.stderr.write(`ok ${err.name}\\n`);',
      'process.stderr.write(`ok ${task.id} ${count}\\n`);',
      "process.stderr.write('ok plain\\n');",
      'process.stderr.write(`ok ${row.path.length}\\n`);',
      'helper.write(`ok ${path}`);',
      'process.stderr.write(`g ${title.slice(0, 50)}\\n`);',
      "console.warn(`h ${task['title']}`);",
      'process.stderr.write(`i ${err.path}\\n`);',
      'process.stderr.write(`j ${task.title.trim()}\\n`);',
      'process.stderr.write(`ok ${path.length}\\n`);',
      "process.stderr.write(`ok ${row['id']}\\n`);",
      'process.stderr.write(`k ${err.title}\\n`);',
    ].join('\n');
    expect(runSinks('probe.ts', src).map((s) => [s.line, s.forms])).toEqual([
      [1, ['path']], [2, ['.title']], [3, ['renderDiffHunks()']], [4, ['.content']], [5, ['name']], [6, ['body']], [7, ['payload']], [13, ['.path']],
      [15, ['title']], [16, ["['title']"]], [17, ['.path']], [18, ['.title']], [21, ['.title']],
    ]);
  });

  it('names a call without a judgement, a judgement that matches another number of calls, and one whose call prints another form', () => {
    const was = 'process.stderr.write(`[a] kept ${path}\\n`);';
    const judged = { 'a.ts': [{ marker: '[a] kept', count: 1, forms: ['path'], why: '' }] };
    expect(unjudged(() => runSinks('a.ts', was), ['a.ts'], judged, {})).toEqual([]);
    const added = `${was}\nprocess.stderr.write(\`[a] new \${title}\\n\`);`;
    expect(unjudged(() => runSinks('a.ts', added), ['a.ts'], judged, {})).toEqual(['a.ts:2 prints ["title"]: process.stderr.write(`[a] new ${title}\\n`)']);
    const twice = `${was}\n${was}`;
    expect(unjudged(() => runSinks('a.ts', twice), ['a.ts'], judged, {})).toEqual(['a.ts: "[a] kept" matches 2 calls, judged 1']);
    const other = 'process.stderr.write(`[a] kept ${path} ${body}\\n`);';
    expect(unjudged(() => runSinks('a.ts', other), ['a.ts'], judged, {})).toEqual(['a.ts: "[a] kept" prints ["path","body"], judged for ["path"]']);
    // A judged file is not read call by call.
    expect(unjudged(() => runSinks('a.ts', added), ['a.ts'], {}, { 'a.ts': 'why' })).toEqual([]);
  });

  // Parses every source file under src/, like the error census; it needs the same headroom.
  const SCAN_TIMEOUT_MS = 30_000;
  it('every log line that prints run text is judged, and every judgement still matches', ({ task }) => {
    expect(task.timeout).toBe(SCAN_TIMEOUT_MS);
    const files = sourceFiles(SRC).map((f) => relative(SRC, f));
    const cache = new Map<string, RunSink[]>();
    const sinksOf = (file: string): RunSink[] => {
      let s = cache.get(file);
      if (s === undefined) { s = runSinks(file, readFileSync(join(SRC, file), 'utf8')); cache.set(file, s); }
      return s;
    };
    expect(unjudged(sinksOf, files, JUDGED, JUDGED_FILES), 'a log line prints a value that can be run text: judge it here, or route it through a wrapper that reduces it').toEqual([]);
    for (const file of Object.keys(JUDGED_FILES)) expect(sinksOf(file).length, `${file} is judged whole but prints no run-text form`).toBeGreaterThan(0);
    for (const [file, entries] of Object.entries(JUDGED)) for (const j of entries) expect(j.why.trim(), `${file}: "${j.marker}"`).not.toBe('');
    for (const [wrapper, why] of Object.entries(SANCTIONED)) expect(why.trim(), wrapper).not.toBe('');
  }, SCAN_TIMEOUT_MS);
});
