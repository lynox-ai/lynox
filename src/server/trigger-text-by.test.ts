import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { LynoxHTTPApi } from './http-api.js';
import { reloadConfig } from '../core/config.js';
import type { Engine } from '../core/engine.js';
import { withoutForeignMarks } from '../core/foreign-marks.js';
import { erasePlanMarks } from '../core/plan-mark-erasure.js';
import { stampExpect } from '../core/plan-stamp.js';
import type { TriggerRecord } from '../types/pipeline.js';

/**
 * Who wrote a plan's title and description (`text_by`), through a real engine and the real
 * dispatcher: a person who enters the text over the task routes is recorded by their principal
 * tag, and only a write of the text records anyone. A stamp, a switch and a workflow plan named by
 * its workflow record no one. A mandate reads another mandate's tag there as it reads it in
 * `created_by`: that a person with access wrote it, never which one. The stamp preview sends the
 * writer beside the subject, outside the digest the confirm is held to.
 */

const SECRET = `t-${randomBytes(12).toString('hex')}`;
const ENV = ['LYNOX_DATA_DIR', 'LYNOX_HTTP_SECRET', 'LYNOX_ALLOW_PLAIN_HTTP', 'LYNOX_VAULT_KEY', 'LYNOX_BILLING_TIER', 'LYNOX_MANAGED_MODE', 'LYNOX_DURABLE_MEMORY_ENABLED'];
type Inner = { engine: Engine; rateCounts: Map<string, unknown>; server: Server | null };

const IDA = 'mandate:ida@example.invalid';
const OLE = 'mandate:ole@example.invalid';
const saved: Record<string, string | undefined> = {};

describe('the task routes record who entered a plan\'s text (real engine)', () => {
  let dir: string;
  let api: LynoxHTTPApi;
  let base: string;
  let engine: Engine;
  let ownerCookie: string;
  let mandateCookie: string;

  beforeAll(async () => {
    for (const k of ENV) saved[k] = process.env[k];
    process.env['LYNOX_HTTP_SECRET'] = SECRET;
    process.env['LYNOX_ALLOW_PLAIN_HTTP'] = 'true';
    process.env['LYNOX_VAULT_KEY'] = `v-${randomBytes(12).toString('hex')}`;
    // A mandate is let in only on the durable memory tools, as on the fleet.
    process.env['LYNOX_DURABLE_MEMORY_ENABLED'] = 'true';
    delete process.env['LYNOX_BILLING_TIER'];
    delete process.env['LYNOX_MANAGED_MODE'];
    dir = mkdtempSync(join(tmpdir(), 'lynox-text-by-'));
    process.env['LYNOX_DATA_DIR'] = dir;
    reloadConfig();
    api = new LynoxHTTPApi();
    await api.init();
    await api.start(0);
    const addr = (api as unknown as Inner).server?.address();
    if (addr === null || addr === undefined || typeof addr === 'string') throw new Error('fixture: no port');
    base = `http://127.0.0.1:${String(addr.port)}`;
    engine = (api as unknown as Inner).engine;
    const { loginSession } = await import('../../packages/web-ui/src/lib/server/auth.js');
    const m = loginSession(SECRET, {
      kind: 'mandate', email: 'ida@example.invalid', display: 'IDA', mandate_id: 'TEST-MANDATE-IDA',
      mandate_expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    })?.token;
    const o = loginSession(SECRET, null)?.token;
    if (m === undefined || o === undefined) throw new Error('fixture: no cookie');
    mandateCookie = m;
    ownerCookie = o;
    engine.getRunHistory()!.insertPlannedPipeline({
      id: 'wf-owner', name: 'Weekly report', goal: 'g', steps: [{ id: 's1', task: 't' }], reasoning: '', estimatedCost: 0,
      createdAt: '2026-01-01T00:00:00.000Z', template: true,
    }, { kind: 'owner' });
  }, 120_000);

  afterAll(async () => {
    await api?.shutdown();
    rmSync(dir, { recursive: true, force: true });
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const ask = async (method: string, path: string, cookie: string, body?: unknown): Promise<{ status: number; json: Record<string, unknown> }> => {
    (api as unknown as Inner).rateCounts.clear();
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { cookie: `lynox_session=${cookie}`, 'content-type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    return { status: res.status, json: text === '' ? {} : JSON.parse(text) as Record<string, unknown> };
  };
  const textBy = (id: string): string | null =>
    (engine.getEngineDb()!.getDb().prepare('SELECT text_by FROM triggers WHERE id = ?').get(id) as { text_by: string | null }).text_by;
  /** The grant id stored beside the writer of the text. */
  const textGrant = (id: string): string | null =>
    (engine.getEngineDb()!.getDb().prepare('SELECT text_by_mandate_id FROM triggers WHERE id = ?').get(id) as { text_by_mandate_id: string | null }).text_by_mandate_id;
  const create = async (cookie: string, body: Record<string, unknown>): Promise<string> => {
    const out = await ask('POST', '/api/tasks', cookie, body);
    expect(out.status, JSON.stringify(out.json)).toBe(201);
    return out.json['id'] as string;
  };

  it('POST by the owner with a title records the owner', async () => {
    const id = await create(ownerCookie, { title: 'Owner plan', description: 'every Monday', scheduleCron: '0 9 * * 1' });
    expect(textBy(id)).toBe('owner');
  });

  const askBearer = async (method: string, path: string, body: unknown): Promise<{ status: number; json: Record<string, unknown> }> => {
    (api as unknown as Inner).rateCounts.clear();
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${SECRET}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, json: text === '' ? {} : JSON.parse(text) as Record<string, unknown> };
  };

  it('POST by the owner\'s token without the browser session records no writer, by the session the owner', async () => {
    const byToken = await askBearer('POST', '/api/tasks', { title: 'Token plan', description: 'every Monday', scheduleCron: '0 9 * * 1' });
    expect(byToken.status, JSON.stringify(byToken.json)).toBe(201);
    const id = byToken.json['id'] as string;
    expect(engine.getRunHistory()!.getTrigger(id), 'positive control: the token\'s text is taken as an outside tool\'s').toMatchObject({ created_by: 'owner', created_untrusted: 'external-tool' });
    expect(textBy(id)).toBeNull();
    const bySession = await create(ownerCookie, { title: 'Session plan', scheduleCron: '0 9 * * 1' });
    expect(textBy(bySession)).toBe('owner');
  });

  it('POST of a titled workflow plan by the owner\'s token records no writer either', async () => {
    const byToken = await askBearer('POST', '/api/tasks', { pipelineId: 'wf-owner', scheduleCron: '0 12 * * 1', title: 'Token report' });
    expect(byToken.status, JSON.stringify(byToken.json)).toBe(201);
    expect(engine.getRunHistory()!.getTrigger(byToken.json['id'] as string)?.title, 'positive control: the title was written').toBe('Token report');
    expect(textBy(byToken.json['id'] as string)).toBeNull();
  });

  it('PATCH of the text by the owner\'s token clears the writer; by the session it records the owner', async () => {
    const id = await create(mandateCookie, { title: 'Token patched', scheduleCron: '0 9 * * 1' });
    expect(textBy(id), 'positive control: the writer before').toBe(IDA);
    const byToken = await askBearer('PATCH', `/api/tasks/${id}`, { description: 'every Thursday', textBy: 'owner' });
    expect(byToken.status).toBe(200);
    expect(engine.getRunHistory()!.getTrigger(id)?.description, 'positive control: the text changed').toBe('every Thursday');
    expect(textBy(id)).toBeNull();
    const bySession = await ask('PATCH', `/api/tasks/${id}`, ownerCookie, { description: 'every Friday' });
    expect(bySession.status).toBe(200);
    expect(textBy(id)).toBe('owner');
  });

  it('POST by a person with access records their tag and their grant id beside it', async () => {
    const id = await create(mandateCookie, { title: 'Ida plan', description: 'every Monday', scheduleCron: '0 9 * * 1' });
    expect(textBy(id)).toBe(IDA);
    expect(textGrant(id)).toBe('TEST-MANDATE-IDA');
  });

  it('POST of a workflow plan without a title records no writer; with a title, the owner', async () => {
    const named = await create(ownerCookie, { pipelineId: 'wf-owner', scheduleCron: '0 9 * * 1' });
    expect(engine.getRunHistory()!.getTrigger(named)?.title, 'positive control: named by its workflow').toBe('Weekly report');
    expect(textBy(named)).toBeNull();
    const titled = await create(ownerCookie, { pipelineId: 'wf-owner', scheduleCron: '0 10 * * 1', title: 'Report for the board' });
    expect(textBy(titled)).toBe('owner');
    expect([textGrant(named), textGrant(titled)], 'no person with access, no grant').toEqual([null, null]);
  });

  it('PATCH of the description records whoever sent it, never what the body claims', async () => {
    const id = await create(ownerCookie, { title: 'Patched', scheduleCron: '0 9 * * 1' });
    const byMandate = await ask('PATCH', `/api/tasks/${id}`, mandateCookie, { description: 'every Tuesday', textBy: 'lynox', textMandateId: 'forged' });
    expect(byMandate.status).toBe(200);
    expect(textBy(id)).toBe(IDA);
    expect(textGrant(id), 'the grant of the request, never the body\'s').toBe('TEST-MANDATE-IDA');
    const byOwner = await ask('PATCH', `/api/tasks/${id}`, ownerCookie, { description: 'every Wednesday', textBy: IDA, textMandateId: 'TEST-MANDATE-IDA' });
    expect(byOwner.status).toBe(200);
    expect(textBy(id)).toBe('owner');
    expect(textGrant(id), 'the grant goes with the writer it named').toBeNull();
  });

  it('PATCH that only switches the plan, or only moves its schedule, keeps the writer of the text', async () => {
    const id = await create(mandateCookie, { title: 'Switched', scheduleCron: '0 9 * * 1' });
    const off = await ask('PATCH', `/api/tasks/${id}`, ownerCookie, { enabled: false });
    expect(off.status).toBe(200);
    const moved = await ask('PATCH', `/api/tasks/${id}`, ownerCookie, { scheduleCron: '0 11 * * 1' });
    expect(moved.status).toBe(200);
    expect(engine.getRunHistory()!.getTrigger(id), 'positive control: both changes landed').toMatchObject({ enabled: 0, schedule_cron: '0 11 * * 1' });
    expect(textBy(id)).toBe(IDA);
    expect(textGrant(id)).toBe('TEST-MANDATE-IDA');
  });

  it('the stamp preview sends the writer beside its subject, and the owner\'s stamp keeps it', async () => {
    const id = await create(mandateCookie, { title: 'Stamped', description: 'every Monday', scheduleCron: '0 9 * * 1' });
    const preview = await ask('GET', `/api/tasks/${id}/stamp-preview`, ownerCookie);
    expect(preview.status).toBe(200);
    expect(preview.json['text_by']).toBe(IDA);
    expect(preview.json['subject'] as Record<string, unknown>).not.toHaveProperty('text_by');
    const confirmed = await ask('POST', `/api/tasks/${id}/confirm`, ownerCookie, { expect: preview.json['expect'] });
    expect(confirmed.status, JSON.stringify(confirmed.json)).toBe(200);
    expect(engine.getRunHistory()!.getTrigger(id), 'positive control: stamped by the owner').toMatchObject({ confirmed_by: 'owner' });
    expect(textBy(id)).toBe(IDA);
  });

  it('a person with access reads another person\'s tag in text_by as it reads it in created_by, and their own and the owner\'s as stored', async () => {
    const db = engine.getEngineDb()!.getDb();
    const ole = await create(ownerCookie, { title: 'Ole plan', scheduleCron: '0 9 * * 1' });
    db.prepare("UPDATE triggers SET created_by = ?, text_by = ?, text_by_mandate_id = 'g-ole' WHERE id = ?").run(OLE, OLE, ole);
    const own = await create(mandateCookie, { title: 'Own plan', scheduleCron: '0 9 * * 1' });
    const owners = await create(ownerCookie, { title: 'Owner text', scheduleCron: '0 9 * * 1' });
    (api as unknown as Inner).rateCounts.clear();
    const list = async (cookie: string): Promise<Map<string, Record<string, unknown>>> => {
      (api as unknown as Inner).rateCounts.clear();
      const res = await fetch(`${base}/api/triggers`, { headers: { cookie: `lynox_session=${cookie}` } });
      expect(res.status).toBe(200);
      const body = await res.json() as { triggers: Array<Record<string, unknown> & { id: string }> };
      return new Map(body.triggers.map((t) => [t.id, t]));
    };
    const asMandate = await list(mandateCookie);
    expect(asMandate.get(ole)).toMatchObject({ created_by: 'mandate:', text_by: 'mandate:' });
    expect(JSON.stringify(asMandate.get(ole))).not.toContain('ole@example.invalid');
    expect(asMandate.get(ole)).not.toHaveProperty('text_by_mandate_id');
    expect(asMandate.get(own)).toMatchObject({ created_by: IDA, text_by: IDA, text_by_mandate_id: 'TEST-MANDATE-IDA' });
    expect(asMandate.get(owners)).toMatchObject({ created_by: 'owner', text_by: 'owner' });
    const asOwner = await list(ownerCookie);
    expect(asOwner.get(ole)).toMatchObject({ created_by: OLE, text_by: OLE, text_by_mandate_id: 'g-ole' });
  });

  it('after a person erasure, the list and the stamp preview send the writer of the text as a deleted person, without grant or address', async () => {
    const db = engine.getEngineDb()!.getDb();
    const UNA = 'mandate:una@example.invalid';
    const una = await create(ownerCookie, { title: 'Una plan', scheduleCron: '0 9 * * 1' });
    db.prepare("UPDATE triggers SET created_by = ?, created_mandate_id = 'g-una', text_by = ?, text_by_mandate_id = 'g-una' WHERE id = ?").run(UNA, UNA, una);
    const ole = await create(ownerCookie, { title: 'Ole text', scheduleCron: '0 9 * * 1' });
    db.prepare('UPDATE triggers SET created_by = ?, text_by = ? WHERE id = ?').run(OLE, OLE, ole);
    expect(erasePlanMarks(db, 'una@example.invalid')).toBe(1);
    expect(textBy(una), 'positive control: the stored writer is the grant\'s pseudonym').toBe('mandate:~g-una');
    const list = async (cookie: string): Promise<Map<string, Record<string, unknown>>> => {
      (api as unknown as Inner).rateCounts.clear();
      const res = await fetch(`${base}/api/triggers`, { headers: { cookie: `lynox_session=${cookie}` } });
      expect(res.status).toBe(200);
      const body = await res.json() as { triggers: Array<Record<string, unknown> & { id: string }> };
      return new Map(body.triggers.map((t) => [t.id, t]));
    };
    const asOwner = await list(ownerCookie);
    expect(asOwner.get(una)).toMatchObject({ created_by: 'mandate:', text_by: 'mandate:~' });
    expect(JSON.stringify(asOwner.get(una))).not.toContain('una@example.invalid');
    // A writer no erasure touched still names its address to the owner.
    expect(asOwner.get(ole)).toMatchObject({ text_by: OLE });
    // A person with access reads either only as another person with access.
    const asMandate = await list(mandateCookie);
    expect(asMandate.get(una)).toMatchObject({ text_by: 'mandate:' });
    expect(asMandate.get(ole)).toMatchObject({ text_by: 'mandate:' });
    const preview = await ask('GET', `/api/tasks/${una}/stamp-preview`, ownerCookie);
    expect(preview.status, JSON.stringify(preview.json)).toBe(200);
    expect(preview.json['text_by']).toBe('mandate:~');
    expect(JSON.stringify(preview.json)).not.toContain('una@example.invalid');
    const olePreview = await ask('GET', `/api/tasks/${ole}/stamp-preview`, ownerCookie);
    expect(olePreview.status).toBe(200);
    expect(olePreview.json['text_by']).toBe(OLE);
  });

  it('the list names its reader by their own tag: the owner as owner, a person with access by their own address', async () => {
    const viewerOf = async (headers: Record<string, string>): Promise<unknown> => {
      (api as unknown as Inner).rateCounts.clear();
      const res = await fetch(`${base}/api/triggers`, { headers });
      expect(res.status).toBe(200);
      const body = await res.json() as { viewer: unknown; viewer_tag: unknown };
      return [body.viewer, body.viewer_tag];
    };
    expect(await viewerOf({ cookie: `lynox_session=${ownerCookie}` })).toEqual(['owner', 'owner']);
    expect(await viewerOf({ authorization: `Bearer ${SECRET}` })).toEqual(['owner', 'owner']);
    expect(await viewerOf({ cookie: `lynox_session=${mandateCookie}` })).toEqual(['mandate', IDA]);
    // A mandate login without a grant id is shown as no viewer, and no text reads as its own.
    const inner = api as unknown as { _principalResolver: (req: unknown) => unknown };
    const resolver = inner._principalResolver;
    api.setPrincipalResolverForTesting(() => ({ kind: 'mandate', email: 'ida@example.invalid' }));
    try {
      expect(await viewerOf({ authorization: `Bearer ${SECRET}` })).toEqual(['none', null]);
    } finally {
      inner._principalResolver = resolver;
    }
  });
});

describe('text_by beside the other marks', () => {
  const base = { id: 't', title: 'x', description: '', status: 'open', assignee: 'lynox', scope_type: 'context', scope_id: '', created_at: 'c', updated_at: 'u', source: 'cron', effect: 'run_agent' } as unknown as TriggerRecord;

  it.each([
    ['another person\'s tag', OLE, 'mandate:'],
    ['the reader\'s own tag', IDA, IDA],
    ['the owner', 'owner', 'owner'],
    ['lynox', 'lynox', 'lynox'],
  ])('withoutForeignMarks shows %s in text_by as it shows it in created_by', (_l, tag, shown) => {
    const out = withoutForeignMarks({ ...base, created_by: tag, text_by: tag }, { kind: 'mandate', email: 'ida@example.invalid', mandateId: 'm-ida' });
    expect([out.created_by, out.text_by]).toEqual([shown, shown]);
  });

  it('the owner reads every text_by as stored', () => {
    expect(withoutForeignMarks({ ...base, text_by: OLE }, { kind: 'owner' }).text_by).toBe(OLE);
  });

  it('the grant id beside another person\'s text_by leaves with the tag; beside the reader\'s own it stays', () => {
    const ida = { kind: 'mandate', email: 'ida@example.invalid', mandateId: 'm-ida' } as const;
    const foreign = withoutForeignMarks({ ...base, text_by: OLE, text_by_mandate_id: 'g-ole' }, ida);
    expect([foreign.text_by, 'text_by_mandate_id' in foreign]).toEqual(['mandate:', false]);
    const own = withoutForeignMarks({ ...base, text_by: IDA, text_by_mandate_id: 'm-ida' }, ida);
    expect(own.text_by_mandate_id).toBe('m-ida');
    expect(withoutForeignMarks({ ...base, text_by: OLE, text_by_mandate_id: 'g-ole' }, { kind: 'owner' }).text_by_mandate_id).toBe('g-ole');
  });

  it('the stamp digest is the same with and without a writer of the text', () => {
    const without = stampExpect(base, null, []);
    expect(stampExpect({ ...base, text_by: 'owner' }, null, [])).toBe(without);
    expect(stampExpect({ ...base, text_by: OLE }, null, [])).toBe(without);
    expect(stampExpect({ ...base, title: 'y' }, null, []), 'positive control: the title is in the digest').not.toBe(without);
  });
});
