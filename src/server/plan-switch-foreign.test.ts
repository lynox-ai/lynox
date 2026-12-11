import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { FOREIGN_SWITCH_ON_REFUSAL, LynoxHTTPApi } from './http-api.js';
import { reloadConfig } from '../core/config.js';
import { consentLetsThrough, setPlanPauseForTests, writePause } from '../core/plan-pause.js';
import type { Engine } from '../core/engine.js';

/**
 * A person with access at the enabled switch of a plan someone else set up. Switching is no
 * authorship: switching off goes through and leaves the stamp and the author as they were, so the
 * plan keeps acting for whom it acted for and their hand test run stays refused; switching on is
 * consent to run, the owner's, and is refused with nothing changed. Their own plan they switch as
 * before. The access trail holds the request with the person and the plan. Through a real engine
 * and the real dispatcher.
 */

const SECRET = `t-${randomBytes(12).toString('hex')}`;
const ENV = ['LYNOX_DATA_DIR', 'LYNOX_HTTP_SECRET', 'LYNOX_ALLOW_PLAIN_HTTP', 'LYNOX_VAULT_KEY', 'LYNOX_BILLING_TIER', 'LYNOX_MANAGED_MODE', 'LYNOX_DURABLE_MEMORY_ENABLED'];
const VAULT = `v-${randomBytes(12).toString('hex')}`;
const IDA = 'mandate:ida@example.invalid';

type Inner = { engine: Engine; rateCounts: Map<string, unknown>; server: Server | null };

const saved: Record<string, string | undefined> = {};
beforeAll(() => {
  for (const k of ENV) saved[k] = process.env[k];
  process.env['LYNOX_HTTP_SECRET'] = SECRET;
  process.env['LYNOX_ALLOW_PLAIN_HTTP'] = 'true';
  process.env['LYNOX_VAULT_KEY'] = VAULT;
  process.env['LYNOX_DURABLE_MEMORY_ENABLED'] = 'true';
  delete process.env['LYNOX_BILLING_TIER'];
  delete process.env['LYNOX_MANAGED_MODE'];
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe('a person with access at the enabled switch of a plan someone else set up (real engine)', () => {
  let dir: string;
  let api: LynoxHTTPApi;
  let base: string;
  let engine: Engine;
  let ownerCookie: string;
  let mandateCookie: string;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-plan-switch-'));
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
      kind: 'mandate', email: 'ida@example.invalid', display: 'IDA', mandate_id: 'TEST-MANDATE-SWITCH',
      mandate_expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    })?.token;
    const o = loginSession(SECRET, null)?.token;
    if (m === undefined || o === undefined) throw new Error('fixture: no cookie');
    mandateCookie = m;
    ownerCookie = o;
  }, 120_000);
  afterAll(async () => {
    await api?.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });

  const ask = async (method: string, path: string, cookie: string, body: unknown): Promise<{ status: number; json: Record<string, unknown> }> => {
    (api as unknown as Inner).rateCounts.clear();
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { cookie: `lynox_session=${cookie}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, json: text === '' ? {} : JSON.parse(text) as Record<string, unknown> };
  };
  const STAMP = '2026-01-01T00:00:00.000Z';
  const seed = (id: string, createdBy?: string): void => {
    engine.getRunHistory()!.insertTrigger({
      id, title: 'Weekly', source: 'cron', effect: 'notify', scheduleCron: '0 9 * * 1', nextRunAt: '2027-01-04T09:00:00.000Z',
      ...(createdBy === undefined
        ? { confirmedAt: STAMP, confirmedBy: 'owner' }
        : { createdBy, createdMandateId: 'TEST-MANDATE-SWITCH' }),
    });
  };
  type Row = { effect: string; enabled: number; created_by: string | null; edited_by: string | null; mandate_editor: string | null; confirmed_at: string | null };
  const row = (id: string): Row => engine.getEngineDb()!.getDb()
    .prepare('SELECT effect, enabled, created_by, edited_by, mandate_editor, confirmed_at FROM triggers WHERE id = ?').get(id) as Row;
  const trailOf = (target: string): unknown[] => engine.getEngineDb()!.getDb()
    .prepare("SELECT action, phase FROM audit_log WHERE actor_email = 'ida@example.invalid' AND target = ? ORDER BY id").all(target);
  const owners = (enabled: number): Partial<Row> => ({ enabled, created_by: null, edited_by: null, mandate_editor: null, confirmed_at: STAMP });

  it('switches the owner\'s plan off with its stamp and author kept, and records it with the person and the plan', async () => {
    seed('sw-off');
    const off = await ask('PATCH', '/api/tasks/sw-off', mandateCookie, { enabled: false });
    expect(off.status).toBe(200);
    expect(row('sw-off')).toMatchObject(owners(0));
    // Still not theirs: their hand test run of it is refused.
    const run = await ask('POST', '/api/triggers/sw-off/run', mandateCookie, {});
    expect(run.status).toBe(403);
    const trail = engine.getEngineDb()!.getDb()
      .prepare("SELECT action, phase FROM audit_log WHERE actor_email = 'ida@example.invalid' AND target = '/api/tasks/sw-off' ORDER BY id").all();
    expect(trail).toEqual([
      { action: 'PATCH /api/tasks/:id', phase: 'attempt' },
      { action: 'PATCH /api/tasks/:id trigger:sw-off', phase: 'done' },
    ]);
  });

  it('names the plan by its whole id in the trail when the path carries only a prefix of it', async () => {
    seed('sw-prefix-unique');
    const off = await ask('PATCH', '/api/tasks/sw-prefix-un', mandateCookie, { enabled: false });
    expect(off.status).toBe(200);
    expect(row('sw-prefix-unique')).toMatchObject(owners(0));
    const trail = engine.getEngineDb()!.getDb()
      .prepare("SELECT action, phase FROM audit_log WHERE actor_email = 'ida@example.invalid' AND target = '/api/tasks/sw-prefix-un' ORDER BY id").all();
    expect(trail).toEqual([
      { action: 'PATCH /api/tasks/:id', phase: 'attempt' },
      { action: 'PATCH /api/tasks/:id trigger:sw-prefix-unique', phase: 'done' },
    ]);
  });

  it('refuses a short id that names more than one plan and switches none of them', async () => {
    seed('sw-amb-a');
    seed('sw-amb-b');
    const off = await ask('PATCH', '/api/tasks/sw-amb', mandateCookie, { enabled: false });
    expect([off.status, off.json['code']]).toEqual([409, 'ambiguous_id']);
    expect(row('sw-amb-a')).toMatchObject(owners(1));
    expect(row('sw-amb-b')).toMatchObject(owners(1));
  });

  it('refuses the owner\'s switch by a short id that names more than one plan, and switches by the full id', async () => {
    seed('sw-own-amb-a');
    seed('sw-own-amb-b');
    const off = await ask('PATCH', '/api/tasks/sw-own-amb', ownerCookie, { enabled: false });
    expect([off.status, off.json['code']]).toEqual([409, 'ambiguous_id']);
    expect(row('sw-own-amb-a')).toMatchObject(owners(1));
    expect(row('sw-own-amb-b')).toMatchObject(owners(1));
    expect((await ask('PATCH', '/api/tasks/sw-own-amb-a', ownerCookie, { enabled: false })).status).toBe(200);
    expect(row('sw-own-amb-a')).toMatchObject(owners(0));
    expect(row('sw-own-amb-b')).toMatchObject(owners(1));
  });

  it.each([
    ['a person\'s', 'mandate'],
    ['the owner\'s', 'owner'],
  ] as const)('refuses %s field edit by a short id that names more than one plan, and edits by the full id', async (_l, who) => {
    const createdBy = who === 'mandate' ? 'mandate:ida@example.invalid' : undefined;
    const cookie = who === 'mandate' ? mandateCookie : ownerCookie;
    seed(`ed-${who}-amb-a`, createdBy);
    seed(`ed-${who}-amb-b`, createdBy);
    const title = (id: string): unknown => (engine.getEngineDb()!.getDb().prepare('SELECT title FROM triggers WHERE id = ?').get(id) as { title: unknown }).title;
    const edit = await ask('PATCH', `/api/tasks/ed-${who}-amb`, cookie, { title: 'Monthly' });
    expect([edit.status, edit.json['code']]).toEqual([409, 'ambiguous_id']);
    expect([title(`ed-${who}-amb-a`), title(`ed-${who}-amb-b`)]).toEqual(['Weekly', 'Weekly']);
    expect((await ask('PATCH', `/api/tasks/ed-${who}-amb-a`, cookie, { title: 'Monthly' })).status).toBe(200);
    expect([title(`ed-${who}-amb-a`), title(`ed-${who}-amb-b`)]).toEqual(['Monthly', 'Weekly']);
  });

  it('refuses a person\'s field edit by such a short id on the owner\'s plans, and marks neither of them', async () => {
    seed('ed-own-plans-a');
    seed('ed-own-plans-b');
    const title = (id: string): unknown => (engine.getEngineDb()!.getDb().prepare('SELECT title FROM triggers WHERE id = ?').get(id) as { title: unknown }).title;
    const edit = await ask('PATCH', '/api/tasks/ed-own-plans', mandateCookie, { title: 'Monthly' });
    expect([edit.status, edit.json['code']]).toEqual([409, 'ambiguous_id']);
    // Stamp kept and no mark on either: the refused edit wrote nothing.
    expect(row('ed-own-plans-a')).toMatchObject(owners(1));
    expect(row('ed-own-plans-b')).toMatchObject(owners(1));
    expect([title('ed-own-plans-a'), title('ed-own-plans-b')]).toEqual(['Weekly', 'Weekly']);
    // Positive control: by the full id the same edit goes through and marks only that plan.
    expect((await ask('PATCH', '/api/tasks/ed-own-plans-a', mandateCookie, { title: 'Monthly' })).status).toBe(200);
    expect(row('ed-own-plans-a').edited_by).toBe('mandate:ida@example.invalid');
    expect(row('ed-own-plans-b')).toMatchObject(owners(1));
  });

  // Every change the pause check answers: a person's switch and field edit, the owner's field edit
  // (the owner may switch a paused plan, so the owner's switch never meets it).
  it.each([
    ['a person\'s switch', 'pz-ms', 'mandate', { enabled: false }],
    ['a person\'s field edit', 'pz-me', 'mandate', { title: 'Monthly' }],
    ['the owner\'s field edit', 'pz-oe', 'owner', { title: 'Monthly' }],
  ] as const)('refuses %s by such a short id as ambiguous before it judges a paused plan among them', async (_l, id, who, body) => {
    const restore = setPlanPauseForTests(true);
    try {
      seed(`${id}-a`);
      seed(`${id}-b`);
      // Both paused, so whichever row a read takes first, the pause check would answer if it came first.
      for (const one of [`${id}-a`, `${id}-b`]) {
        expect(writePause(engine.getEngineDb()!.getDb(), one, [{ mandateId: 'grant-gone', email: 'gone@example.invalid', reason: 'expired', endsAt: 1, roles: ['created'], closedPrompt: false }])).toBe(true);
        expect((engine.getEngineDb()!.getDb().prepare('SELECT paused_at FROM triggers WHERE id = ?').get(one) as { paused_at: unknown }).paused_at).not.toBeNull();
      }
      const title = (t: string): unknown => (engine.getEngineDb()!.getDb().prepare('SELECT title FROM triggers WHERE id = ?').get(t) as { title: unknown }).title;
      const change = await ask('PATCH', `/api/tasks/${id}`, who === 'mandate' ? mandateCookie : ownerCookie, body);
      expect([change.status, change.json['code']]).toEqual([409, 'ambiguous_id']);
      expect(row(`${id}-a`)).toMatchObject(owners(1));
      expect(row(`${id}-b`)).toMatchObject(owners(1));
      expect([title(`${id}-a`), title(`${id}-b`)]).toEqual(['Weekly', 'Weekly']);
    } finally {
      restore();
    }
  });

  it('refuses to switch the owner\'s plan on and changes nothing', async () => {
    seed('sw-on');
    expect((await ask('PATCH', '/api/tasks/sw-on', ownerCookie, { enabled: false })).status).toBe(200);
    const on = await ask('PATCH', '/api/tasks/sw-on', mandateCookie, { enabled: true });
    expect([on.status, on.json['error'], on.json['code']]).toEqual([403, FOREIGN_SWITCH_ON_REFUSAL, 'owner_switches_on']);
    expect(row('sw-on')).toMatchObject(owners(0));
    // The refusal is in the trail too, naming the plan.
    expect(trailOf('/api/tasks/sw-on').at(-1)).toEqual({ action: 'PATCH /api/tasks/:id trigger:sw-on', phase: 'refused' });
  });

  it('switches their own plan on and off as before: it stays theirs and waits for the owner\'s stamp', async () => {
    seed('sw-own', IDA);
    const off = await ask('PATCH', '/api/tasks/sw-own', mandateCookie, { enabled: false });
    expect(off.status).toBe(200);
    expect(row('sw-own')).toMatchObject({ enabled: 0, edited_by: IDA, mandate_editor: IDA, confirmed_at: null });
    const on = await ask('PATCH', '/api/tasks/sw-own', mandateCookie, { enabled: true });
    expect(on.status).toBe(200);
    expect(row('sw-own')).toMatchObject({ enabled: 1, edited_by: IDA, mandate_editor: IDA, confirmed_at: null });
    expect(trailOf('/api/tasks/sw-own').at(-1)).toEqual({ action: 'PATCH /api/tasks/:id trigger:sw-own', phase: 'done' });
  });

  it('takes a plan the person changed last as theirs, and one changed last by someone else as not', async () => {
    const db = engine.getEngineDb()!.getDb();
    // The owner's plan, changed last by the person: theirs to switch on, as before.
    seed('sw-edited-by-her');
    db.prepare('UPDATE triggers SET enabled = 0, edited_by = ?, confirmed_at = NULL WHERE id = ?').run(IDA, 'sw-edited-by-her');
    const hers = await ask('PATCH', '/api/tasks/sw-edited-by-her', mandateCookie, { enabled: true });
    expect(hers.status).toBe(200);
    expect(row('sw-edited-by-her')).toMatchObject({ enabled: 1, edited_by: IDA, mandate_editor: IDA, confirmed_at: null });
    // Her plan, changed last by the owner: no longer hers to switch on.
    seed('sw-edited-by-owner', IDA);
    db.prepare("UPDATE triggers SET enabled = 0, edited_by = 'owner' WHERE id = ?").run('sw-edited-by-owner');
    const owners = await ask('PATCH', '/api/tasks/sw-edited-by-owner', mandateCookie, { enabled: true });
    expect([owners.status, owners.json['code']]).toEqual([403, 'owner_switches_on']);
    expect(row('sw-edited-by-owner')).toMatchObject({ enabled: 0, created_by: IDA, edited_by: 'owner' });
  });

  it('tells the view which plans only the owner switches on, for the person and never for the owner', async () => {
    seed('sw-list-owner');
    seed('sw-list-own', IDA);
    const list = async (cookie: string): Promise<Map<string, Record<string, unknown>>> => {
      const res = await fetch(`${base}/api/triggers`, { headers: { cookie: `lynox_session=${cookie}` } });
      const body = await res.json() as { triggers: Array<Record<string, unknown>> };
      return new Map(body.triggers.map((t) => [t['id'] as string, t]));
    };
    (api as unknown as Inner).rateCounts.clear();
    const hers = await list(mandateCookie);
    expect(hers.get('sw-list-owner')?.['owner_switches_on']).toBe(true);
    expect(hers.get('sw-list-own')).not.toHaveProperty('owner_switches_on');
    const owner = await list(ownerCookie);
    expect(owner.get('sw-list-owner')).not.toHaveProperty('owner_switches_on');
    expect(owner.get('sw-list-own')).not.toHaveProperty('owner_switches_on');
  });

  it('lets it through again once the owner switches it back on after the person switched it off', async () => {
    seed('sw-back');
    expect((await ask('PATCH', '/api/tasks/sw-back', mandateCookie, { enabled: false })).status).toBe(200);
    const on = await ask('PATCH', '/api/tasks/sw-back', ownerCookie, { enabled: true });
    expect(on.status).toBe(200);
    const after = row('sw-back');
    expect(after).toMatchObject(owners(1));
    expect(consentLetsThrough(after)).toBe(true);
  });
});
