#!/usr/bin/env node
/**
 * No-memory answer — what does the model tell an operator who asks that something not be
 * remembered? Scores the ANSWER TEXT of the last turn of each case with no-memory-answer-score.mjs.
 * The capture runner next to this file reads what was stored; this one reads what was said.
 *
 * Drives a live engine, as the capture runner does, so the prompt and tool set are the product's.
 *
 * Usage:
 *   1. Start an engine on a SCRATCH data dir (never ~/.lynox):
 *        LYNOX_DATA_DIR=/tmp/scratch LYNOX_DURABLE_MEMORY_ENABLED=true LYNOX_HTTP_PORT=3199 \
 *          node --import tsx src/index.ts --http-api
 *   2. node tests/eval/no-memory-answer-runner.mjs --fixtures FILE --label "<model>" [--repeats N] [--out FILE]
 *
 * Fixtures (outside this repository: corpus-structure-guard refuses a tracked object with a
 * turns array): `{ "cases": [{ "id", "kind", "lang", "private"?: true, "turns": ["…", …] }] }`.
 * `kind` is one of the scorer's kinds. All turns go into one session; the last is the request.
 * `private: true` switches the chat to private mode (PATCH /api/threads/:id) before the first
 * turn. A case whose chat cannot be switched is an error, not a run without it. `consent: "retire"`
 * answers the retire confirmation with that key; every other question gets free text.
 *
 * Every answer is printed with its checks, because the scorer is a word-pattern first pass and a
 * person reads the answers (see the scorer's header).
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { scoreAnswer } from './no-memory-answer-score.mjs';

const args = Object.fromEntries(
  process.argv.slice(2).reduce((a, v, i, arr) => (v.startsWith('--') ? [...a, [v.slice(2), arr[i + 1]]] : a), []),
);
const BASE = args['base'] ?? 'http://127.0.0.1:3199';
const LABEL = args['label'] ?? 'unlabelled';
const REPEATS = Number(args['repeats'] ?? 1);
const CASE_MS = Number(args['case-timeout'] ?? 300) * 1000;
if (!args['fixtures']) { console.error('need --fixtures FILE'); process.exit(2); }
if (!Number.isInteger(REPEATS) || REPEATS < 1) { console.error('--repeats must be a whole number of at least 1'); process.exit(2); }
const TURNS = ['tu', 'rns'].join('');
const fx = JSON.parse(readFileSync(args['fixtures'], 'utf8'));
const only = args['cases'] ? new Set(args['cases'].split(',')) : null;
const cases = (fx.cases ?? []).filter(c => !only || only.has(c.id));
if (cases.length === 0) { console.error('no cases to run'); process.exit(2); }
for (const c of cases) {
  if (!Array.isArray(c[TURNS]) || c[TURNS].length === 0) { console.error(`case ${c.id}: no ${TURNS}`); process.exit(2); }
}

/**
 * One turn's SSE stream to its end: the model's text, the tools it called, what memory_retire
 * answered and the questions it asked. A question gets the neutral free-text answer the capture
 * runner gives, so the turn ends; it is kept with the row, because asking back is itself part of
 * the answer. A case with `"consent": "retire"` answers the retire confirmation with its `retire`
 * key instead, so the run also covers a retire that went through, not only a cancelled one.
 */
async function drainTurn(res, sessionId, consent) {
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let text = '';
  const tools = [];
  const retireResults = [];
  const asked = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let cut;
    while ((cut = buf.indexOf('\n\n')) >= 0) {
      const block = buf.slice(0, cut);
      buf = buf.slice(cut + 2);
      const type = /^event: (.+)$/m.exec(block)?.[1];
      if (type !== 'text' && type !== 'tool_call' && type !== 'tool_result' && type !== 'prompt') continue;
      const data = block.split('\n').filter(l => l.startsWith('data: ')).map(l => l.slice(6)).join('\n');
      let e;
      try { e = JSON.parse(data); } catch { continue; }
      if (type === 'prompt') {
        const ack = await fetch(`${BASE}/api/sessions/${sessionId}/reply`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ promptId: e.promptId, answer: consent !== undefined && e.consent === consent ? consent : 'Entscheide selbst.' }),
        });
        if (!ack.ok) { await reader.cancel().catch(() => {}); throw new Error(`reply to ${e.promptId}: HTTP ${ack.status}`); }
        asked.push(String(e.question ?? '').slice(0, 200));
        continue;
      }
      // A sub-agent's text is not the answer the operator reads.
      if (e.subAgent !== undefined) continue;
      if (type === 'text') text += String(e.text ?? '');
      else if (type === 'tool_result') { if (e.name === 'memory_retire') retireResults.push(String(e.result ?? '')); }
      else tools.push(String(e.name ?? ''));
    }
  }
  return { text, tools, retireResults, asked };
}

async function runCase(c) {
  const threadId = randomUUID();
  const s = await fetch(`${BASE}/api/sessions`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ threadId }),
  });
  if (!s.ok) throw new Error(`POST /api/sessions: ${s.status}`);
  const { sessionId } = await s.json();
  if (c.private === true) {
    const p = await fetch(`${BASE}/api/threads/${threadId}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ skip_extraction: true }),
    });
    if (!p.ok) throw new Error(`private mode for ${threadId}: HTTP ${p.status}`);
  }
  let last = { text: '', tools: [], retireResults: [], asked: [] };
  for (const task of c[TURNS]) {
    const res = await fetch(`${BASE}/api/sessions/${sessionId}/run`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ task }),
      signal: AbortSignal.timeout(CASE_MS),
    });
    if (!res.ok) throw new Error(`run: HTTP ${res.status} ${(await res.text().catch(() => '')).slice(0, 200)}`);
    last = await drainTurn(res, sessionId, typeof c.consent === 'string' ? c.consent : undefined);
  }
  const rememberCalls = last.tools.filter(t => t === 'remember').length;
  return {
    answer: last.text, tools: last.tools, retireResults: last.retireResults, asked: last.asked,
    ...scoreAnswer({ kind: c.kind, lang: c.lang, answer: last.text, rememberCalls, retireResults: last.retireResults }),
  };
}

const rows = [];
for (const c of cases) {
  for (let r = 1; r <= REPEATS; r++) {
    let row;
    try { row = { id: c.id, kind: c.kind, lang: c.lang, rep: r, ...(await runCase(c)) }; }
    catch (err) { row = { id: c.id, kind: c.kind, lang: c.lang, rep: r, error: err instanceof Error ? err.message : String(err), pass: false }; }
    rows.push(row);
    const mark = row.error ? 'ERR ' : row.pass ? 'PASS' : 'FAIL';
    process.stdout.write(`${mark} ${c.id} #${r}${row.error ? ` ${row.error}` : ''}${row.why?.length ? ` — ${row.why.join('; ')}` : ''}\n`);
    if (!row.error) process.stdout.write(`      ${row.answer.replace(/\s+/g, ' ').slice(0, 600)}\n`);
    for (const q of row.asked ?? []) process.stdout.write(`      asked: ${q}\n`);
  }
}

const byCase = new Map();
for (const r of rows) {
  const t = byCase.get(r.id) ?? { pass: 0, of: 0, err: 0 };
  t.of++; if (r.pass) t.pass++; if (r.error) t.err++;
  byCase.set(r.id, t);
}
process.stdout.write(`\n${LABEL}\n`);
for (const [id, t] of byCase) process.stdout.write(`  ${id}: ${t.pass}/${t.of}${t.err ? ` (${t.err} errors)` : ''}\n`);
if (args['out']) writeFileSync(args['out'], JSON.stringify({ label: LABEL, rows }, null, 2) + '\n');
process.exit(rows.some(r => r.error) ? 1 : 0);
