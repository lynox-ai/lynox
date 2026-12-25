import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { LynoxHTTPApi } from './http-api.js';
import { reloadConfig } from '../core/config.js';
import type { ArtifactStore } from '../core/artifact-store.js';
import { StampedWriteRefused } from '../core/stamp-write-rule.js';

/**
 * The gallery route (`POST /api/artifacts`, what "save to gallery" in the chat calls) refuses content
 * that holds only the engine's placeholder, not a document, with 422 and writes
 * nothing. Real content, also a larger document that quotes the placeholder, is saved as before.
 * On a booted engine, because the store has to be the one the route uses.
 */
describe('POST /api/artifacts with the placeholder (real engine)', () => {
  const SECRET = `t-${randomBytes(12).toString('hex')}`;
  const ENV = ['LYNOX_DATA_DIR', 'LYNOX_HTTP_SECRET', 'LYNOX_ALLOW_PLAIN_HTTP', 'LYNOX_VAULT_KEY'];
  const saved: Record<string, string | undefined> = {};
  let api: LynoxHTTPApi | undefined;
  let baseUrl: string;
  let dir: string | undefined;

  const store = (): ArtifactStore => (api as unknown as { engine: { getArtifactStore: () => ArtifactStore } }).engine.getArtifactStore();

  async function post(body: Record<string, unknown>): Promise<{ status: number; text: string }> {
    const res = await fetch(`${baseUrl}/api/artifacts`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${SECRET}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, text: await res.text() };
  }

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-artifact-route-'));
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

  const PLACEHOLDER = '[evicted after successful save — 5251 chars. The artifact is persisted; its id and file path are in the tool result below. read_file that path if you need the content again.]';

  it('is refused with 422, as a new artifact and as an update, and nothing is written', async () => {
    const before = store().list({ kind: 'owner' }).length;
    const refused = await post({ title: 'Pitch', content: PLACEHOLDER });
    expect(refused.status).toBe(422);
    expect(refused.text).toContain("This is only the assistant's placeholder, not a document. Nothing was saved.");
    // The code is what the web UI reads to say this in the person's language.
    expect(JSON.parse(refused.text)).toMatchObject({ code: 'artifact_placeholder' });
    expect(store().list({ kind: 'owner' })).toHaveLength(before);

    const doc = store().save({ title: 'Pitch', content: '<h1>Pitch</h1>' }, { kind: 'owner' });
    expect((await post({ id: doc.id, title: 'Pitch', content: PLACEHOLDER })).status).toBe(422);
    expect(store().get(doc.id, { kind: 'owner' })?.content).toBe('<h1>Pitch</h1>');
  }, 60_000);

  it('control: a larger document that quotes the placeholder is saved', async () => {
    const quoting = `<h1>About the save bug</h1><p>The chat showed: ${PLACEHOLDER}</p>${'<p>Details.</p>'.repeat(200)}`;
    const ok = await post({ title: 'Bug report', content: quoting });
    expect(ok.status).toBe(201);
    expect(store().list({ kind: 'owner' }).some((a) => a.title === 'Bug report')).toBe(true);
  }, 60_000);

  it('refuses an update whose file is a link with 409, and writes nothing through it', async () => {
    const doc = store().save({ title: 'Linked', content: '<h1>Linked</h1>' }, { kind: 'owner' });
    const target = join(dir!, 'outside-target.txt');
    writeFileSync(target, 'kept');
    const file = join(dir!, 'artifacts', `${doc.id}.html`);
    rmSync(file);
    symlinkSync(target, file);
    const refused = await post({ id: doc.id, title: 'Linked', content: '<h1>new</h1>' });
    expect(refused.status).toBe(409);
    expect(JSON.parse(refused.text)).toMatchObject({
      code: 'artifact_file_refused',
      error: 'The artifact\'s file is a link or has more than one name (a hard link), so it was not written; nothing was saved. Send the save again without an id to keep the content as a new artifact.',
    });
    expect(readFileSync(target, 'utf-8')).toBe('kept');
  }, 60_000);

  // The owner keeps a stamp, so the rule refuses their save for three reasons only: each gets its own
  // code and text. Any other reason is not translated into a cause that would not be the case.
  it.each([
    ['unreadable', 'artifact_stamp_unreadable', 'This artifact cannot be saved, because lynox cannot tell where its data came from. Nothing was saved. Save it again without an id to keep the content as a new artifact.'],
    ['type', 'artifact_stamp_type', 'This artifact holds data read through a store connection, so it can only be saved as markdown or mermaid. Nothing was saved.'],
    ['no_isolation', 'artifact_stamp_no_isolation', 'This artifact holds data read through a store connection, and this instance no longer keeps such data apart, so it cannot be saved. Nothing was saved.'],
  ] as const)('answers a refusal of the rule for stamped data (%s) with 409, its code and its text', async (refusal, code, error) => {
    const doc = store().save({ title: 'Kept apart', content: '<h1>v1</h1>' }, { kind: 'owner' });
    const spy = vi.spyOn(store(), 'save').mockImplementationOnce(() => { throw new StampedWriteRefused(refusal, 'report'); });
    try {
      const refused = await post({ id: doc.id, title: 'Kept apart', content: '<h1>v2</h1>' });
      expect(refused.status).toBe(409);
      expect(JSON.parse(refused.text)).toEqual(expect.objectContaining({ code, error }));
    } finally {
      spy.mockRestore();
    }
    expect(store().get(doc.id, { kind: 'owner' })?.content).toBe('<h1>v1</h1>');
  }, 60_000);

  it('gives no other refusal of the rule a 409 and a cause', async () => {
    const doc = store().save({ title: 'Kept apart', content: '<h1>v1</h1>' }, { kind: 'owner' });
    const spy = vi.spyOn(store(), 'save').mockImplementationOnce(() => { throw new StampedWriteRefused('erasing', 'report'); });
    try {
      const res = await post({ id: doc.id, title: 'Kept apart', content: '<h1>v2</h1>' });
      expect(res.status).toBe(500);
      expect(res.text).not.toContain('artifact_stamp');
    } finally {
      spy.mockRestore();
    }
  }, 60_000);

  it('control: real content is saved', async () => {
    const ok = await post({ title: 'Plan', content: '<h1>Plan</h1>' });
    expect(ok.status).toBe(201);
    expect(store().list({ kind: 'owner' }).some((a) => a.title === 'Plan')).toBe(true);
  }, 60_000);
});
