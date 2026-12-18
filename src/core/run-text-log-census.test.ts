/**
 * Census of the log lines that print a value which can be run text without being an error: a
 * path, a name, a title, a body, a diff. The error census (`error-egress-census.test.ts`) sees
 * only the forms of an error; a line like the write_file diff preview printed what a run wrote
 * and passed it. Here every stderr, stdout, console or logger call that prints such a value is
 * held to a judgement: why its value is no text a run read or wrote, or under which condition it
 * is printed. A new one fails until someone judges it.
 *
 * The census is by FORM: it sees an identifier or a property named in `RUNISH` and the calls in
 * `RUN_CALLS`, nowhere else. A value under another name passes, and so does one joined in before
 * the call (`const line = path + …`). The wrappers in `SANCTIONED` decide themselves what they
 * print and are not read into. A judgement holds while its marker matches exactly `count` calls
 * and those calls print exactly `forms`; it does NOT see a change in where the value comes from.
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
/** Wrappers that decide what they print: errors (`error-egress.ts`), schedules, tables, hosts. */
const SANCTIONED = /^(errorText|reducedErrorText|processErrorText|scheduleInLog|tableInLog|hostForLog|targetForLog)$/;

function isSink(call: ts.CallExpression): boolean {
  const callee = call.expression.getText();
  return callee === 'process.stderr.write' || callee === 'process.stdout.write'
    || /^console\.(error|warn|log|info|debug)$/.test(callee) || LOGGER_CALLEE.test(callee);
}

/** The run-text forms in `node`, in source order: `name`, `.name` for a property, `call()`. */
function forms(node: ts.Node, out: string[]): void {
  if (ts.isCallExpression(node)) {
    const callee = node.expression.getText();
    if (SANCTIONED.test(callee)) return;
    if (RUN_CALLS.test(callee)) { out.push(`${callee}()`); return; }
  }
  if (ts.isPropertyAccessExpression(node)) {
    const isCallee = ts.isCallExpression(node.parent) && node.parent.expression === node;
    // `err.name` and the like are the error census's.
    const ofError = ts.isIdentifier(node.expression) && ERRISH.test(node.expression.text);
    if (!isCallee && !ofError && RUNISH.test(node.name.text)) { out.push(`.${node.name.text}`); return; }
  }
  if (ts.isIdentifier(node)) {
    const p = node.parent;
    const nameOnly = ts.isPropertyAccessExpression(p) || (ts.isCallExpression(p) && p.expression === node)
      || (ts.isPropertyAssignment(p) && p.name === node);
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
    { marker: '${file}', count: 11, forms: Array.of('file', 'file', 'file', 'file', 'file', 'file', 'file', 'file', 'file', 'file', 'file'), why: 'a file name in the API profile directory: the profile id a connection was saved under, or a file the operator put there' },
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
  'integrations/search/search-probe.ts': [
    { marker: 'search probe:', count: 2, forms: ['.name', '.name'], why: 'the name of the search provider' },
  ],
  'integrations/search/search-provider.ts': [
    { marker: 'search failed (', count: 1, forms: ['.name', '.name'], why: 'the names of the two search providers' },
  ],
  'server/http-api.ts': [
    { marker: '${method} ${url} ${status}', count: 1, forms: ['url'], why: 'the request URL through requestLogUrl: every query value, addresses, CRM contacts and webhook tokens replaced; other path segments are kept as sent' },
    { marker: 'droppedAllowedOriginWarning(entry)', count: 1, forms: ['entry'], why: 'an allowed-origin entry of the operator\'s configuration' },
    { marker: 'failed, the sweep tries again', count: 1, forms: ['.name'], why: 'the name of a registered sink, a lynox literal' },
    { marker: 'Grant for the credential write to', count: 1, forms: ['name'], why: 'the name of a vault entry, never its value' },
    { marker: 'stopping the run of deleted schedule', count: 1, forms: ['params'], why: 'the schedule id from the route' },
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
    ].join('\n');
    expect(runSinks('probe.ts', src).map((s) => [s.line, s.forms])).toEqual([
      [1, ['path']], [2, ['.title']], [3, ['renderDiffHunks()']], [4, ['.content']], [5, ['name']], [6, ['body']], [7, ['payload']], [13, ['.path']],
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
  }, SCAN_TIMEOUT_MS);
});
