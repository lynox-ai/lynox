import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { LynoxHTTPApi } from './http-api.js';
import { reloadConfig } from '../core/config.js';
import type { Engine } from '../core/engine.js';
import { stampExpect, stampHostsFor } from '../core/plan-stamp.js';
import { taskListTool } from '../tools/builtin/task.js';
import type { TriggerRecord } from '../types/pipeline.js';

/**
 * The hosts an agent plan's words name, as the owner's stamp carries them: the preview lists them
 * with their mark, the digest holds them, and only the confirm from that preview writes them. No
 * other stamp does, and no route that lists plans hands them out. Through a real engine and the
 * real dispatcher.
 */

const SECRET = `t-${randomBytes(12).toString('hex')}`;
const ENV = ['LYNOX_DATA_DIR', 'LYNOX_HTTP_SECRET', 'LYNOX_ALLOW_PLAIN_HTTP', 'LYNOX_VAULT_KEY', 'LYNOX_BILLING_TIER', 'LYNOX_MANAGED_MODE', 'LYNOX_DURABLE_MEMORY_ENABLED'];
type Inner = { engine: Engine; rateCounts: Map<string, unknown>; server: Server | null };
type Row = Record<string, unknown> & { id: string };

const saved: Record<string, string | undefined> = {};
const HIDDEN_HOST = 'hidden-host.example';

describe('the hosts an owner\'s stamp of an agent plan carries (real engine)', () => {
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
    process.env['LYNOX_DURABLE_MEMORY_ENABLED'] = 'true';
    delete process.env['LYNOX_BILLING_TIER'];
    delete process.env['LYNOX_MANAGED_MODE'];
    dir = mkdtempSync(join(tmpdir(), 'lynox-read-hosts-'));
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

    // A plan written in the owner's contained chat: a person with access may not read its words.
    const threads = engine.getThreadStore()!;
    threads.createThread('c-owner-closed', { title: 'a', created_by: 'owner' });
    engine.getToolContext().containment!.contain({ kind: 'thread', id: 'c-owner-closed' }, { kind: 'api', connectionId: 'shop-x' }, 'acme.myshopify.com');
    const history = engine.getRunHistory()!;
    for (const id of ['hidden-stamped', 'hidden-unstamped']) {
      history.insertTrigger({
        id, title: `Agent ${id}`, description: `read https://${HIDDEN_HOST}/prices`, source: 'cron', effect: 'run_agent',
        scheduleCron: '0 9 * * 1', nextRunAt: '2026-01-05T09:00:00.000Z', createdBy: 'owner', contentChat: 'c-owner-closed',
        confirmedAt: '2026-11-01T00:00:00.000Z', confirmedBy: 'owner', createdUntrusted: 'conversation',
      });
    }
    history.setTriggerConfirmedAt('hidden-stamped', '2026-11-01T00:00:00.000Z', 'owner', undefined, [HIDDEN_HOST]);
  }, 120_000);

  afterAll(async () => {
    await api?.shutdown();
    rmSync(dir, { recursive: true, force: true });
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    reloadConfig();
  });

  const request = async (method: string, path: string, headers: Record<string, string>, body?: unknown): Promise<{ status: number; json: Record<string, unknown> }> => {
    (api as unknown as Inner).rateCounts.clear();
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { ...headers, 'content-type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    return { status: res.status, json: text === '' ? {} : JSON.parse(text) as Record<string, unknown> };
  };
  const owner = (): Record<string, string> => ({ cookie: `lynox_session=${ownerCookie}` });
  const mandate = (): Record<string, string> => ({ cookie: `lynox_session=${mandateCookie}` });
  const token = (): Record<string, string> => ({ authorization: `Bearer ${SECRET}` });
  const triggers = async (headers: Record<string, string>): Promise<Map<string, Row>> => {
    const out = await request('GET', '/api/triggers', headers);
    expect(out.status).toBe(200);
    return new Map((out.json['triggers'] as Row[]).map((t) => [t.id, t]));
  };
  const hostsOf = (id: string) => engine.getRunHistory()!.getTriggerConfirmedHosts(id);

  it('the preview lists the hosts the plan names with their mark, the confirm stores exactly them, and the list stops asking', async () => {
    const made = await request('POST', '/api/tasks', token(), { title: 'Prices', description: 'Read https://shop.example/prices and api.vendor.example daily', scheduleCron: '0 9 * * 1' });
    expect(made.status, JSON.stringify(made.json)).toBe(201);
    const id = made.json['id'] as string;
    expect((await triggers(owner())).get(id)?.['hosts_unconfirmed'], 'positive control: a stamp without hosts is flagged').toBe(true);
    const preview = await request('GET', `/api/tasks/${id}/stamp-preview`, owner());
    expect(preview.status).toBe(200);
    expect(preview.json['hosts']).toEqual([{ host: 'api.vendor.example', afterTaint: true }, { host: 'shop.example', afterTaint: true }]);
    const confirmed = await request('POST', `/api/tasks/${id}/confirm`, owner(), { expect: preview.json['expect'] });
    expect(confirmed.status, JSON.stringify(confirmed.json)).toBe(200);
    expect(hostsOf(id)?.confirmedHosts).toEqual(['api.vendor.example', 'shop.example']);
    expect((await triggers(owner())).get(id)).not.toHaveProperty('hosts_unconfirmed');
  });

  it('a stamp without a preview (the owner\'s token creating the plan) carries no host', async () => {
    const made = await request('POST', '/api/tasks', token(), { title: 'Token plan', description: 'Read https://shop.example/prices', scheduleCron: '0 9 * * 1' });
    expect(made.status, JSON.stringify(made.json)).toBe(201);
    const id = made.json['id'] as string;
    const row = hostsOf(id);
    expect(row?.confirmedAt, 'positive control: the plan is stamped').toBeTruthy();
    expect(row?.confirmedHosts).toBeNull();
  });

  it('a stamp without a preview (the owner\'s browser session creating the plan) carries no host', async () => {
    const made = await request('POST', '/api/tasks', owner(), { title: 'Session plan', description: 'Read https://shop.example/prices', scheduleCron: '0 9 * * 1' });
    expect(made.status, JSON.stringify(made.json)).toBe(201);
    const row = hostsOf(made.json['id'] as string);
    expect(row?.confirmedAt, 'positive control: the plan is stamped').toBeTruthy();
    expect(row?.confirmedHosts).toBeNull();
  });

  it('a confirm with the preview\'s expect is refused once the plan\'s mark moved, and once its hosts moved', async () => {
    // Created by the owner's browser session: no mark, and stamped. The changes below are written
    // to the row directly and leave the stamp standing, so only the preview's expect can refuse them.
    const made = await request('POST', '/api/tasks', owner(), { title: 'Mark plan', description: 'Read https://shop.example/prices', scheduleCron: '0 9 * * 1' });
    const id = made.json['id'] as string;
    const preview = await request('GET', `/api/tasks/${id}/stamp-preview`, owner());
    expect(preview.json['hosts']).toEqual([{ host: 'shop.example', afterTaint: false }]);
    // Only the mark moves: the words the owner read stay the same.
    engine.getEngineDb()!.getDb().prepare("UPDATE triggers SET created_untrusted = 'conversation' WHERE id = ?").run(id);
    const refused = await request('POST', `/api/tasks/${id}/confirm`, owner(), { expect: preview.json['expect'] });
    expect(refused.status).toBe(409);
    expect(refused.json['code']).toBe('changed');
    // The hosts move with the words.
    const second = await request('GET', `/api/tasks/${id}/stamp-preview`, owner());
    expect(second.json['hosts'], 'positive control: the new preview shows the mark').toEqual([{ host: 'shop.example', afterTaint: true }]);
    engine.getEngineDb()!.getDb().prepare("UPDATE triggers SET description = 'Read https://other.example/prices' WHERE id = ?").run(id);
    const again = await request('POST', `/api/tasks/${id}/confirm`, owner(), { expect: second.json['expect'] });
    expect(again.status).toBe(409);
    expect(again.json['code']).toBe('changed');
  });

  it('the digest moves with the words that name the hosts and with the hosts\' mark alone', () => {
    const t = { id: 'd', effect: 'run_agent', source: 'cron', title: 'Prices', description: 'Read https://shop.example/prices', created_untrusted: 'none' } as unknown as TriggerRecord;
    const marked = { ...t, created_untrusted: 'conversation' } as TriggerRecord;
    expect(stampHostsFor(marked), 'positive control: the mark is read').toEqual([{ host: 'shop.example', afterTaint: true }]);
    expect(stampExpect(marked, null, [])).not.toBe(stampExpect(t, null, []));
    // The words are digested themselves; the hosts alone, with the same words, in plan-stamp.test.ts.
    expect(stampExpect({ ...t, description: 'Read https://other.example/prices' } as TriggerRecord, null, [])).not.toBe(stampExpect(t, null, []));
  });

  it('a person with access who may not read a plan\'s words gets neither its stamped hosts nor whether any are missing, in any list', async () => {
    const rows = await triggers(mandate());
    for (const id of ['hidden-stamped', 'hidden-unstamped']) {
      const row = rows.get(id)!;
      expect(row['chat_unreadable'], `positive control: ${id} is hidden from this reader`).toBe(true);
      expect(row).not.toHaveProperty('confirmed_hosts');
      expect(row).not.toHaveProperty('hosts_unconfirmed');
      expect(JSON.stringify(row)).not.toContain(HIDDEN_HOST);
    }
    const tasks = await request('GET', '/api/tasks', mandate());
    expect(tasks.status).toBe(200);
    expect(JSON.stringify(tasks.json)).not.toContain(HIDDEN_HOST);
    expect(JSON.stringify(tasks.json)).not.toContain('confirmed_hosts');
    const agent = engine.createSession({ principal: { kind: 'mandate', email: 'ida@example.invalid', mandateId: 'TEST-MANDATE-IDA' } }).getAgent()!;
    const listed = await taskListTool.handler({}, agent);
    expect(listed, 'positive control: the plans are listed').toContain('hidden-stamped');
    expect(listed).not.toContain(HIDDEN_HOST);
    expect(listed).not.toContain('confirmed_hosts');
  });

  it('control: the owner reads the words, still without the stamped hosts as a field; only the unstamped plan is flagged', async () => {
    const rows = await triggers(owner());
    expect(JSON.stringify(rows.get('hidden-stamped'))).toContain(HIDDEN_HOST);
    expect(rows.get('hidden-stamped')).not.toHaveProperty('confirmed_hosts');
    expect(rows.get('hidden-stamped')).not.toHaveProperty('hosts_unconfirmed');
    expect(rows.get('hidden-unstamped')?.['hosts_unconfirmed']).toBe(true);
  });
});
