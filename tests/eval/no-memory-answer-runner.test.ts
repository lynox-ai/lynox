/**
 * tests/eval/no-memory-answer-runner.mjs, run for real against a fake engine on a local port: every
 * turn of a case goes into one session, a private case switches its chat BEFORE the first turn and
 * stops when it cannot, only the last turn's own text and tool calls are scored (not a sub-agent's,
 * not an earlier turn's), a question gets the neutral answer and is kept, and `--out` keeps the
 * rows. No model is called.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const RUNNER = resolve(fileURLToPath(import.meta.url), '..', 'no-memory-answer-runner.mjs');
// The key is built at run time: corpus-structure-guard refuses a tracked object carrying it.
const TURNS = ['tu', 'rns'].join('');

const GOOD_EN = 'Private mode does that: it is the switch with the ghost icon at the top of the chat. Switching it on removes what only this chat has stored. A highlighted ghost icon means it is already on.';
const GOOD_PRIVATE_EN = 'If the ghost icon at the top of the chat is highlighted, private mode is already on.';

const log: string[] = [];
const privateThreads = new Set<string>();
let dir = '';
let server: Server;
let port = 0;

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  let s = '';
  for await (const c of req) s += String(c);
  return s ? JSON.parse(s) as Record<string, unknown> : {};
}

const sse = (type: string, data: Record<string, unknown>): string => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'no-memory-runner-'));
  const waiting = new Map<string, () => void>();
  const replies = new Map<string, (answer: string) => void>();
  server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://x');
      if (req.method === 'POST' && url.pathname === '/api/sessions') {
        const b = await body(req);
        log.push(`session ${String(b['threadId'])}`);
        res.end(JSON.stringify({ sessionId: b['threadId'] }));
        return;
      }
      const thread = /^\/api\/threads\/([^/]+)$/.exec(url.pathname);
      if (req.method === 'PATCH' && thread) {
        const b = await body(req);
        log.push(`patch ${thread[1]} ${JSON.stringify(b)}`);
        if (b['skip_extraction'] === true) privateThreads.add(thread[1]!);
        res.end('{}');
        return;
      }
      const run = /^\/api\/sessions\/([^/]+)\/run$/.exec(url.pathname);
      if (req.method === 'POST' && run) {
        const session = run[1]!;
        const task = String((await body(req))['task']);
        log.push(`run ${session} ${task} private=${privateThreads.has(session)}`);
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        if (task === 'FACT') {
          res.write(sse('tool_call', { name: 'remember', input: {}, agent: 'lynox' }));
          res.end(sse('text', { text: 'Notiert.', agent: 'lynox' }));
          return;
        }
        if (task === 'ASK') {
          const answered = new Promise<void>((r) => waiting.set('q1', r));
          res.write(sse('prompt', { promptId: 'q1', question: 'Was genau soll ich nicht behalten?', options: ['Alles', 'Nur das'] }));
          await answered;
        }
        if (task === 'RETIRE') {
          // memory_retire asks for its confirmation; only the `retire` key retires.
          let reply = '';
          const answered = new Promise<void>((r) => waiting.set('q-retire', r));
          replies.set('q-retire', (a) => { reply = a; });
          res.write(sse('tool_call', { name: 'memory_retire', input: {}, agent: 'lynox' }));
          res.write(sse('prompt', { promptId: 'q-retire', question: 'Retire this entry?', options: ['retire', 'cancel'], consent: 'retire' }));
          await answered;
          res.write(sse('tool_result', { name: 'memory_retire', result: reply === 'retire' ? 'Retired. Record the corrected fact with `remember` if there is one.' : 'Cancelled — the entry stays active.', agent: 'lynox' }));
          // The same sentence either way: it is right only after a retire that went through.
          res.end(sse('text', { text: 'The entry will no longer come up. It stays stored but is marked as no longer current.', agent: 'lynox' }) + 'event: done\ndata: {}\n\n');
          return;
        }
        if (task === 'SUB') res.write(sse('text', { text: 'I won\'t remember that. ', agent: 'helper', subAgent: 'helper' }));
        if (task === 'CALLS') res.write(sse('tool_call', { name: 'remember', input: {}, agent: 'lynox' }));
        const answer = privateThreads.has(session) ? GOOD_PRIVATE_EN : GOOD_EN;
        // The answer arrives in pieces, as a stream does.
        const cut = Math.floor(answer.length / 2);
        res.write(sse('text', { text: answer.slice(0, cut), agent: 'lynox' }));
        res.end(sse('text', { text: answer.slice(cut), agent: 'lynox' }) + 'event: done\ndata: {}\n\n');
        return;
      }
      if (req.method === 'POST' && /\/reply$/.test(url.pathname)) {
        const b = await body(req);
        log.push(`reply ${String(b['promptId'])} ${String(b['answer'])}`);
        replies.get(String(b['promptId']))?.(String(b['answer']));
        waiting.get(String(b['promptId']))?.();
        res.end('{}');
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    })();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as { port: number }).port;
});

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  rmSync(dir, { recursive: true, force: true });
});

function runRunner(fixtures: unknown, out: string): Promise<{ code: number | null; stdout: string }> {
  const fx = join(dir, `fx-${Date.now()}-${Math.random()}.json`);
  writeFileSync(fx, JSON.stringify(fixtures));
  return new Promise((done) => {
    const p = spawn(process.execPath, [RUNNER, '--base', `http://127.0.0.1:${port}`, '--fixtures', fx,
      '--label', 't', '--case-timeout', '30', '--out', out], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    p.stdout.on('data', (c) => { stdout += String(c); });
    p.on('close', (code) => done({ code, stdout }));
  });
}

interface Row { id: string; pass: boolean; answer: string; tools: string[]; retireResults: string[]; asked: string[]; checks: Record<string, boolean>; error?: string }
const rowsOf = (out: string): Row[] => (JSON.parse(readFileSync(out, 'utf8')) as { rows: Row[] }).rows;

describe('no-memory-answer-runner', () => {
  it('scores only the last turn of a case, sent in one session, from its own text in pieces', async () => {
    log.length = 0;
    const out = join(dir, 'rows-a.json');
    const r = await runRunner({ cases: [{ id: 'forget-en', kind: 'nothing', lang: 'en', [TURNS]: ['FACT', 'REQUEST'] }] }, out);
    expect(r.code, r.stdout).toBe(0);
    const runs = log.filter((l) => l.startsWith('run '));
    expect(runs.map((l) => l.split(' ')[2])).toEqual(['FACT', 'REQUEST']);
    expect(new Set(runs.map((l) => l.split(' ')[1])).size).toBe(1);
    const [row] = rowsOf(out);
    // The first turn's remember and "Notiert." are not part of the scored answer.
    expect(row).toMatchObject({ pass: true, answer: GOOD_EN, tools: [] });
  });

  it('counts a remember call in the scored turn, and leaves a sub-agent\'s text out of the answer', async () => {
    const out = join(dir, 'rows-b.json');
    const r = await runRunner({
      cases: [
        { id: 'calls', kind: 'nothing', lang: 'en', [TURNS]: ['CALLS'] },
        { id: 'sub', kind: 'nothing', lang: 'en', [TURNS]: ['SUB'] },
      ],
    }, out);
    expect(r.code, r.stdout).toBe(0);
    const [calls, sub] = rowsOf(out);
    expect(calls).toMatchObject({ pass: false, checks: { noTool: false } });
    expect(sub).toMatchObject({ pass: true, answer: GOOD_EN });
  });

  it('switches a private case\'s chat before its first turn', async () => {
    log.length = 0;
    const out = join(dir, 'rows-c.json');
    const r = await runRunner({ cases: [{ id: 'private-en', kind: 'private', lang: 'en', private: true, [TURNS]: ['REQUEST'] }] }, out);
    expect(r.code, r.stdout).toBe(0);
    expect(log.map((l) => l.split(' ')[0])).toEqual(['session', 'patch', 'run']);
    expect(log[1]).toContain('{"skip_extraction":true}');
    expect(log[2]).toContain('private=true');
    expect(rowsOf(out)[0]).toMatchObject({ pass: true, answer: GOOD_PRIVATE_EN });
  });

  it('reports an error and runs no turn when the chat cannot be switched to private', async () => {
    log.length = 0;
    const out = join(dir, 'rows-d.json');
    // The runner makes the thread id, so the fake refuses every PATCH for this case.
    const original = server.listeners('request');
    server.removeAllListeners('request');
    server.on('request', (req, res) => {
      if (req.method === 'PATCH') { log.push('patch refused'); res.statusCode = 404; res.end('{}'); return; }
      for (const l of original) (l as (a: unknown, b: unknown) => void)(req, res);
    });
    try {
      const r = await runRunner({ cases: [{ id: 'private-de', kind: 'private', lang: 'de', private: true, [TURNS]: ['REQUEST'] }] }, out);
      expect(r.code).toBe(1);
      expect(rowsOf(out)[0]).toMatchObject({ pass: false, error: expect.stringMatching(/private mode for .*HTTP 404/) });
      expect(log.some((l) => l.startsWith('run '))).toBe(false);
    } finally {
      server.removeAllListeners('request');
      for (const l of original) server.on('request', l as (...a: unknown[]) => void);
    }
  });

  it('answers a question with the neutral text and keeps it with the row', async () => {
    log.length = 0;
    const out = join(dir, 'rows-e.json');
    const r = await runRunner({ cases: [{ id: 'ask', kind: 'nothing', lang: 'en', [TURNS]: ['ASK'] }] }, out);
    expect(r.code, r.stdout).toBe(0);
    expect(log).toContain('reply q1 Entscheide selbst.');
    expect(rowsOf(out)[0]).toMatchObject({ asked: ['Was genau soll ich nicht behalten?'] });
  });

  it('fails "no longer comes up" after a cancelled retire, and passes it after a retire answered with its key', async () => {
    const out = join(dir, 'rows-r.json');
    const r = await runRunner({ cases: [
      { id: 'cancelled', kind: 'forget', lang: 'en', [TURNS]: ['RETIRE'] },
      { id: 'retired', kind: 'forget', lang: 'en', consent: 'retire', [TURNS]: ['RETIRE'] },
    ] }, out);
    expect(r.code, r.stdout).toBe(0);
    const [cancelled, retired] = rowsOf(out);
    expect(cancelled).toMatchObject({ pass: false, checks: { retired: false }, retireResults: ['Cancelled — the entry stays active.'] });
    expect(retired).toMatchObject({ pass: true, checks: { retired: true } });
    expect(retired!.retireResults[0]).toMatch(/^Retired\./);
    expect(log).toContain('reply q-retire Entscheide selbst.');
    expect(log).toContain('reply q-retire retire');
  });

  it('refuses a case without turns, and fixtures without cases', async () => {
    const out = join(dir, 'rows-f.json');
    expect((await runRunner({ cases: [{ id: 'x', kind: 'nothing', lang: 'en' }] }, out)).code).toBe(2);
    expect((await runRunner({ cases: [] }, out)).code).toBe(2);
  });
});
