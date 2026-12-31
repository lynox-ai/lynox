import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { LynoxHTTPApi } from './http-api.js';
import { reloadConfig } from '../core/config.js';
import type { ToolContext } from '../core/tool-context.js';
import type { IMemory } from '../types/memory.js';
import type { ArtifactStore } from '../core/artifact-store.js';
import type { RunHistory } from '../core/run-history.js';

/**
 * A memory or artifact write may name the chat it comes from (`source_thread_id`). From a
 * contained chat a memory write is refused with 409 before anything is written, and an artifact
 * is saved stamped as that chat's save, or refused where it cannot be. Without the field, or from
 * another chat, it goes through as before. On a booted engine, because the record has to be wired where
 * the routes look for it.
 */
describe('memory and artifact writes from a contained chat (real engine)', () => {
  // Built at runtime, never a literal: a key-shaped fixture string is what the commit-time
  // secret scan looks for, and this repo is public.
  const SECRET = `t-${randomBytes(12).toString('hex')}`;
  const ENV = ['LYNOX_DATA_DIR', 'LYNOX_HTTP_SECRET', 'LYNOX_ALLOW_PLAIN_HTTP', 'LYNOX_VAULT_KEY'];
  const saved: Record<string, string | undefined> = {};
  let api: LynoxHTTPApi | undefined;
  let baseUrl: string;
  let dir: string | undefined;

  function engine(): { getToolContext: () => ToolContext; getMemory: () => IMemory | null; getArtifactStore: () => ArtifactStore | null; getRunHistory: () => RunHistory | null } {
    return (api as unknown as { engine: ReturnType<typeof engine> }).engine;
  }

  async function call(method: string, path: string, body: Record<string, unknown>): Promise<{ status: number; text: string }> {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { Authorization: `Bearer ${SECRET}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, text: await res.text() };
  }

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-contained-writes-'));
    for (const k of ENV) saved[k] = process.env[k];
    process.env['LYNOX_DATA_DIR'] = dir;
    process.env['LYNOX_HTTP_SECRET'] = SECRET;
    process.env['LYNOX_ALLOW_PLAIN_HTTP'] = 'true';
    process.env['LYNOX_VAULT_KEY'] = `v-${randomBytes(12).toString('hex')}`;
    reloadConfig();
    api = new LynoxHTTPApi();
    await api.init();
    await api.start(0);
    const addr = (api as unknown as { server: Server | null }).server?.address();
    if (addr === null || addr === undefined || typeof addr === 'string') throw new Error('no port');
    baseUrl = `http://127.0.0.1:${addr.port}`;
    engine().getToolContext().containment!.contain({ kind: 'thread', id: 't-contained' }, { kind: 'api', connectionId: 'shop-acme' }, 'acme.myshopify.com');
  }, 120_000);

  afterAll(async () => {
    try {
      await api?.shutdown();
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
      reloadConfig();
    }
  });

  const REFUSAL = 'Not saved: this chat read data through a store connection, or this engine cannot read whether it did, and what it holds stays in it.';
  const memory = async (): Promise<string> => (await engine().getMemory()!.load('knowledge')) ?? '';

  it('PUT /api/memory/:ns: refused from a contained chat; written without the field or from another chat', async () => {
    const refused = await call('PUT', '/api/memory/knowledge', { content: 'put-from-contained', source_thread_id: 't-contained' });
    expect(refused.status).toBe(409);
    expect(refused.text).toContain(REFUSAL);
    expect(await memory()).not.toContain('put-from-contained');
    expect((await call('PUT', '/api/memory/knowledge', { content: 'put-plain' })).status).toBe(200);
    expect(await memory()).toContain('put-plain');
    expect((await call('PUT', '/api/memory/knowledge', { content: 'put-free', source_thread_id: 't-free' })).status).toBe(200);
    expect(await memory()).toContain('put-free');
  }, 60_000);

  it('POST /api/memory/:ns/append: the same', async () => {
    expect((await call('POST', '/api/memory/knowledge/append', { text: 'append-from-contained', source_thread_id: 't-contained' })).status).toBe(409);
    expect(await memory()).not.toContain('append-from-contained');
    expect((await call('POST', '/api/memory/knowledge/append', { text: 'append-plain' })).status).toBe(200);
    expect((await call('POST', '/api/memory/knowledge/append', { text: 'append-free', source_thread_id: 't-free' })).status).toBe(200);
    const after = await memory();
    expect(after).toContain('append-plain');
    expect(after).toContain('append-free');
  }, 60_000);

  it('PATCH /api/memory/:ns: the same', async () => {
    expect((await call('PUT', '/api/memory/knowledge', { content: 'line-one' })).status).toBe(200);
    expect((await call('PATCH', '/api/memory/knowledge', { old_content: 'line-one', new_content: 'patched-contained', source_thread_id: 't-contained' })).status).toBe(409);
    expect(await memory()).toContain('line-one');
    expect(await memory()).not.toContain('patched-contained');
    expect((await call('PATCH', '/api/memory/knowledge', { old_content: 'line-one', new_content: 'patched-free', source_thread_id: 't-free' })).status).toBe(200);
    expect(await memory()).toContain('patched-free');
  }, 60_000);

  it('POST /api/artifacts: stamped as the chat\'s save from a contained chat; the owner\'s without the field or from another chat', async () => {
    const store = engine().getArtifactStore()!;
    const ctx = engine().getToolContext();
    const before = ctx.shellIsolation;
    ctx.shellIsolation = { kind: 'sidecar', socket: '/run/lynox/shell.sock', root: {} } as never;
    try {
      const saved = await call('POST', '/api/artifacts', { title: 'from-contained', content: '# report', type: 'markdown', source_thread_id: 't-contained' });
      expect(saved.status).toBe(201);
      const id = (JSON.parse(saved.text) as { id: string }).id;
      expect(store.get(id, { kind: 'owner' })?.stamped).toBe(true);
      const diagram = await call('POST', '/api/artifacts', { title: 'diagram-contained', content: 'graph TD; A-->B', type: 'mermaid', source_thread_id: 't-contained' });
      expect(diagram.status).toBe(201);
      expect(store.get((JSON.parse(diagram.text) as { id: string }).id, { kind: 'owner' })?.stamped).toBe(true);
      // Stamped data is kept as markdown or mermaid only: an html card from such a chat is not saved.
      const html = await call('POST', '/api/artifacts', { title: 'html-contained', content: '<p>x</p>', type: 'html', source_thread_id: 't-contained' });
      expect(html.status).toBe(409);
      expect(html.text).toContain('artifact_stamp_type');
      const plain = await call('POST', '/api/artifacts', { title: 'plain', content: '# x', type: 'markdown' });
      const free = await call('POST', '/api/artifacts', { title: 'from-free', content: '# x', type: 'markdown', source_thread_id: 't-free' });
      expect([plain.status, free.status]).toEqual([201, 201]);
      for (const r of [plain, free]) expect(store.get((JSON.parse(r.text) as { id: string }).id, { kind: 'owner' })?.stamped).toBeUndefined();
    } finally {
      ctx.shellIsolation = before;
    }
    const titles = store.list({ kind: 'owner' }).map((a) => a.title);
    expect(titles).not.toContain('html-contained');
  }, 60_000);

  it('POST /api/artifacts from a contained chat: refused where it cannot be stamped, nothing saved', async () => {
    const store = engine().getArtifactStore()!;
    const containment = engine().getToolContext().containment!;
    const titles = (): string[] => store.list({ kind: 'owner' }).map((a) => a.title);
    // Without an isolated shell no stamped data is kept.
    const unisolated = await call('POST', '/api/artifacts', { title: 'no-isolation', content: '# x', type: 'markdown', source_thread_id: 't-contained' });
    expect(unisolated.status).toBe(409);
    expect(unisolated.text).toContain('artifact_stamp_no_isolation');
    expect(unisolated.text).toContain('This chat read data through a store connection, and this instance does not keep such data apart');
    // A chat counted as contained that gives no stamp, and one whose record cannot be read, keep the refusal.
    const clean = vi.spyOn(containment, 'writerStamp').mockReturnValue('clean');
    const noStamp = await call('POST', '/api/artifacts', { title: 'no-stamp', content: '# x', type: 'markdown', source_thread_id: 't-contained' });
    clean.mockRestore();
    expect(noStamp.status).toBe(409);
    expect(noStamp.text).toContain(REFUSAL);
    const unreadable = vi.spyOn(containment, 'writerStamp').mockImplementation(() => { throw new Error('record unreadable'); });
    const unread = await call('POST', '/api/artifacts', { title: 'unreadable', content: '# x', type: 'markdown', source_thread_id: 't-contained' });
    unreadable.mockRestore();
    expect(unread.status).toBe(409);
    expect(unread.text).toContain(REFUSAL);
    // A refusal the rule for the chat has beyond the owner's three (here an unknown host) is answered as such, not as an error.
    const ctx = engine().getToolContext();
    const before = ctx.shellIsolation;
    ctx.shellIsolation = { kind: 'sidecar', socket: '/run/lynox/shell.sock', root: {} } as never;
    const hostUnknown = vi.spyOn(containment, 'writerStamp').mockReturnValue('host_unknown');
    try {
      const unknownHost = await call('POST', '/api/artifacts', { title: 'host-unknown', content: '# x', type: 'markdown', source_thread_id: 't-contained' });
      expect(unknownHost.status).toBe(409);
      expect(unknownHost.text).toContain(REFUSAL);
    } finally {
      hostUnknown.mockRestore();
      ctx.shellIsolation = before;
    }
    expect((await call('POST', '/api/artifacts', { title: 'bad-id', content: '# x', source_thread_id: 7 })).status).toBe(400);
    for (const t of ['no-isolation', 'no-stamp', 'unreadable', 'host-unknown', 'bad-id']) expect(titles()).not.toContain(t);
  }, 60_000);

  it('the "Fixen" chat context of a run a contained chat started contains the session\'s chat; another run does not (control)', async () => {
    const history = engine().getRunHistory()!;
    const containment = engine().getToolContext().containment!;
    history.insertPipelineRun({ id: 'run-contained', manifestName: 'r', status: 'failed', manifestJson: '{}', originThreadId: 't-contained' });
    history.insertPipelineRun({ id: 'run-free', manifestName: 'r', status: 'failed', manifestJson: '{}', originThreadId: 't-free' });
    const open = async (runId: string): Promise<string> => {
      const created = await call('POST', '/api/sessions', {});
      const { sessionId } = JSON.parse(created.text) as { sessionId: string };
      // No model key in this test: the run stops at the preflight, after the context is resolved.
      await call('POST', `/api/sessions/${sessionId}/run`, { task: 'fix it', context: { kind: 'run', id: runId } });
      return sessionId;
    };
    const reader = await open('run-contained');
    expect(containment.isContained({ threadId: reader })).toBe(true);
    const other = await open('run-free');
    expect(containment.isContained({ threadId: other })).toBe(false);
  }, 60_000);

  it('a chat opened from a contained one (context contained-origin) is not contained by the marker', async () => {
    const containment = engine().getToolContext().containment!;
    const created = await call('POST', '/api/sessions', {});
    const { sessionId } = JSON.parse(created.text) as { sessionId: string };
    await call('POST', `/api/sessions/${sessionId}/run`, { task: 'improve the descriptions', context: { kind: 'contained-origin', id: 't-contained' } });
    expect(containment.isContained({ threadId: 't-contained' })).toBe(true);
    expect(containment.isContained({ threadId: sessionId })).toBe(false);
  }, 60_000);
});
