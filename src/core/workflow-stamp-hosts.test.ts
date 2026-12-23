import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { EngineDb } from './engine-db.js';
import { WorkflowStore } from './workflow-store.js';
import type { PlannedPipeline } from '../types/pipeline.js';
import { stampedReadHosts, withOwnerStamp, workflowStampHolds, workflowStepHosts } from './workflow-stamp.js';
import { workflowHostsTag, workflowStampExpect, workflowStampExpected, workflowStampHostsShown } from './plan-stamp.js';

// The hosts a workflow's steps name, which the owner's stamp from its preview lists: taken from the
// text the digest covers, written only by that confirm, and handed to a run only while the stamp
// holds on the very copy it runs.

const AT = '2026-12-01T08:00:00.000Z';
const LATER = '2026-12-02T08:00:00.000Z';

function workflow(steps: PlannedPipeline['steps'], over: Partial<PlannedPipeline> = {}): PlannedPipeline {
  return {
    id: 'wf-prices', name: 'Prices', goal: 'g', reasoning: 'r', estimatedCost: 0, createdAt: AT,
    executed: false, template: true, mode: 'autonomous', parameters: [], steps, ...over,
  } as PlannedPipeline;
}

describe('the hosts a workflow\'s stamp lists', () => {
  const dirs: string[] = [];
  const engines: EngineDb[] = [];
  function store(): { store: WorkflowStore; engine: EngineDb } {
    const dir = mkdtempSync(join(tmpdir(), 'lynox-wf-hosts-'));
    dirs.push(dir);
    const engine = new EngineDb(join(dir, 'engine.db'), 'k'.repeat(32));
    engines.push(engine);
    return { store: new WorkflowStore(engine), engine };
  }
  afterEach(() => {
    for (const e of engines.splice(0)) { try { e.close(); } catch { /* closed */ } }
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  const save = (s: WorkflowStore, planned: PlannedPipeline): void => {
    s.upsert({ id: planned.id, name: planned.name, definitionJson: JSON.stringify(planned), isTemplate: true }, null);
  };
  const stored = (s: WorkflowStore, id: string): PlannedPipeline => JSON.parse(s.get(id)!.definitionJson) as PlannedPipeline;
  const listed = (p: PlannedPipeline): unknown => (p as { stamp?: { hosts?: unknown } }).stamp?.hosts;

  describe('which hosts the steps name', () => {
    it('reads each step\'s task and the text of its literal call, as exact tokens, sorted and once', () => {
      expect(workflowStepHosts(workflow([
        { id: 's1', task: 'Read https://Shop.Example.com./prices and http://www.gold.example' },
        { id: 's2', task: 'compare', tool: 'http_request', input_template: { url: 'https://api.rates.example/v1', headers: { note: ['see https://data.example/x'] } } },
        { id: 's3', task: 'again https://shop.example.com/other' },
      ]))).toEqual(['api.rates.example', 'data.example', 'shop.example.com', 'www.gold.example']);
    });

    it('reads a long step without a space in time linear in its length', () => {
      // A quadratic reading of a 400k-character token takes minutes; a linear one, milliseconds.
      const long = `https://shop.example.com/${'a'.repeat(400_000)}`;
      const marks = '{{a'.repeat(130_000);
      const started = Date.now();
      expect(workflowStepHosts(workflow([{ id: 's1', task: long }, { id: 's2', task: marks }]))).toEqual(['shop.example.com']);
      expect(Date.now() - started).toBeLessThan(5_000);
    });

    it('reads an address followed by a long run of punctuation in time linear in its length', () => {
      // Trailing punctuation trimmed by an anchored pattern restarts at every mark: minutes for 400k.
      const dots = `https://shop.example.com/x${'.'.repeat(400_000)}a`;
      const closing = `https://data.example/y${').'.repeat(200_000)}`;
      const started = Date.now();
      expect(workflowStepHosts(workflow([{ id: 's1', task: dots }, { id: 's2', task: closing }]))).toEqual(['data.example', 'shop.example.com']);
      expect(Date.now() - started).toBeLessThan(5_000);
    });

    it('reads each step on its own: braces opened in one step and closed in the next drop nothing', () => {
      expect(workflowStepHosts(workflow([
        { id: 's1', task: 'Note: {{' },
        { id: 's2', task: 'Read https://shop.example.com/x }} later' },
      ]))).toEqual(['shop.example.com']);
      expect(workflowStepHosts(workflow([
        { id: 's1', task: 'Read https://data.example/{{' },
        { id: 's2', task: 'x', tool: 'http_request', input_template: { url: 'params.path}}', note: 'and https://rates.example/v1' } },
      ]))).toEqual(['data.example', 'rates.example']);
      // Nor does an address run on into the next step's text.
      expect(workflowStepHosts(workflow([
        { id: 's1', task: 'Read https://shop.example' },
        { id: 's2', task: '.evil.example/x' },
      ]))).toEqual(['shop.example']);
    });

    it('drops a sentence\'s punctuation after an address that ends at its host', () => {
      expect(workflowStepHosts(workflow([
        { id: 's1', task: 'Read the prices (https://shop.example.com)' },
        { id: 's2', task: 'Compare with https://rates.example, then https://data.example;' },
        { id: 's3', task: 'Check "https://gold.example"!' },
      ]))).toEqual(['data.example', 'gold.example', 'rates.example', 'shop.example.com']);
    });

    it('takes only web addresses: a file name or a bare name in a step is no site', () => {
      expect(workflowStepHosts(workflow([
        { id: 's1', task: 'Save the summary to report.pdf and notes.md, read data.csv and www.gold.example' },
      ]))).toEqual([]);
    });

    it('names no host a parameter fills in at run time, and no subdomain of a named one', () => {
      expect(workflowStepHosts(workflow([
        { id: 's1', task: 'Read {{params.url}}' },
        { id: 's2', task: 'x', tool: 'http_request', input_template: { url: '{{params.url}}' } },
        { id: 's3', task: 'Read https://{{params.shop.example}}/feed' },
        { id: 's4', task: 'Read https://{{params.tenant}}.myshopify.com/products.json' },
        { id: 's5', task: 'Read https://shop.example.com/{{params.path}}/feed.json' },
        { id: 's6', task: 'Read https://shop.example.com/{{ params.path }} and https://shop.example.co{{ x }}' },
        { id: 's7', task: 'Fetch {{ a https://evil.example b }} now' },
        { id: 's8', task: 'Read {{params.base}}https://shop.example.com/feed' },
      ]))).toEqual([]);
      expect(workflowStepHosts(workflow([{ id: 's1', task: 'Read https://example.com/' }]))).toEqual(['example.com']);
    });

    it('takes a name written in Unicode letters as the token a read compares, and shows both', () => {
      const wf = workflow([{ id: 's1', task: 'Read https://bücher.example/neu' }]);
      expect(workflowStepHosts(wf)).toEqual(['xn--bcher-kva.example']);
      expect(workflowStampHostsShown(wf, false)).toEqual([{ host: 'xn--bcher-kva.example', unicode: 'bücher.example', afterTaint: false }]);
      expect(workflowStampHostsShown(workflow([{ id: 's1', task: 'Read https://plain.example/' }]), true))
        .toEqual([{ host: 'plain.example', afterTaint: true }]);
    });
  });

  describe('what the preview sends back', () => {
    it('holds the hosts with their mark beside the digest and who answers, each told apart', () => {
      const hosts = workflowStampHostsShown(workflow([{ id: 's1', task: 'https://a.example' }]), false);
      const marked = workflowStampHostsShown(workflow([{ id: 's1', task: 'https://a.example' }]), true);
      const asks = { count: 1, name: 'ida@example.invalid' };
      const read = workflowStampExpected(workflowStampExpect('d1', asks, hosts));
      expect(read.steps).toBe('d1');
      expect(read.asks).not.toBeNull();
      expect(read.hosts).toBe(workflowHostsTag(hosts));
      expect(workflowHostsTag(marked)).not.toBe(workflowHostsTag(hosts));
      // No hosts: the expect is the one an older preview sent.
      expect(workflowStampExpect('d1', null, [])).toBe('d1');
      expect(workflowStampExpected('d1')).toEqual({ steps: 'd1', asks: null, hosts: null });
      expect(workflowStampExpected(workflowStampExpect('d1', null, hosts))).toEqual({ steps: 'd1', asks: null, hosts: workflowHostsTag(hosts) });
    });
  });

  describe('the confirm from the preview', () => {
    it('lists the hosts of the definition it compared, and the stamp then hands them to a run', () => {
      const { store: s, engine } = store();
      save(s, workflow([{ id: 's1', task: 'Read https://shop.example.com/prices' }]));
      const digest = s.stampDigest(stored(s, 'wf-prices'));
      expect(s.stampCurrent('wf-prices', AT, digest, true)).toBe(true);
      const now = stored(s, 'wf-prices');
      expect(listed(now)).toEqual(['shop.example.com']);
      expect(workflowStampHolds(engine, now)).toBe(true);
      expect([...(s.stampedReadHosts(now) ?? [])]).toEqual(['shop.example.com']);
    });

    it('on a stamp that already holds, writes only the list, and keeps the stamp\'s time', () => {
      const { store: s } = store();
      save(s, workflow([{ id: 's1', task: 'Read https://shop.example.com/prices' }]));
      // Stamped once without the list (the scheduling route's stamp, which shows no hosts).
      expect(s.stampCurrent('wf-prices', AT)).toBe(true);
      expect(listed(stored(s, 'wf-prices'))).toBeUndefined();
      expect(s.stampedReadHosts(stored(s, 'wf-prices'))).toBeUndefined();
      expect(s.stampCurrent('wf-prices', LATER, s.stampDigest(stored(s, 'wf-prices')), true)).toBe(true);
      const now = stored(s, 'wf-prices');
      expect([now.confirmedAt, listed(now)]).toEqual([AT, ['shop.example.com']]);
      expect([...(s.stampedReadHosts(now) ?? [])]).toEqual(['shop.example.com']);
    });

    it('writes nothing when the steps moved since the preview, also on a stamp that holds', () => {
      const { store: s } = store();
      save(s, workflow([{ id: 's1', task: 'Read https://shop.example.com/prices' }]));
      expect(s.stampCurrent('wf-prices', AT)).toBe(true);
      expect(s.stampCurrent('wf-prices', LATER, 'not-the-digest', true)).toBe(false);
      expect(listed(stored(s, 'wf-prices'))).toBeUndefined();
    });

    it('lists nothing without the digest it compared against', () => {
      const { store: s } = store();
      save(s, workflow([{ id: 's1', task: 'Read https://shop.example.com/prices' }]));
      expect(s.stampCurrent('wf-prices', AT, undefined, true)).toBe(true);
      expect(listed(stored(s, 'wf-prices'))).toBeUndefined();
    });

    it('every other stamp lists none: a stamp over changed steps replaces the list', () => {
      const { store: s } = store();
      save(s, workflow([{ id: 's1', task: 'Read https://shop.example.com/prices' }]));
      expect(s.stampCurrent('wf-prices', AT, s.stampDigest(stored(s, 'wf-prices')), true)).toBe(true);
      // The steps change, the stamp is kept beside them; the scheduling route stamps them again.
      save(s, { ...stored(s, 'wf-prices'), steps: [{ id: 's1', task: 'Read https://shop.example.com/prices and https://other.example/' }] });
      expect(s.stampCurrent('wf-prices', LATER)).toBe(true);
      expect(listed(stored(s, 'wf-prices'))).toBeUndefined();
    });
  });

  describe('what a run is handed', () => {
    it('nothing once the steps change under the stamp, and nothing without the engine\'s hash', () => {
      const { store: s, engine } = store();
      save(s, workflow([{ id: 's1', task: 'Read https://shop.example.com/prices' }]));
      expect(s.stampCurrent('wf-prices', AT, s.stampDigest(stored(s, 'wf-prices')), true)).toBe(true);
      const stamped = stored(s, 'wf-prices');
      const changed = { ...stamped, steps: [{ id: 's1', task: 'Read https://shop.example.com/prices then mail them' }] };
      expect(stampedReadHosts(engine, changed)).toBeUndefined();
      expect(stampedReadHosts(null, stamped)).toBeUndefined();
    });

    it('only hosts the steps still name, whatever else the stored list holds', () => {
      const { engine } = store();
      const base = withOwnerStamp(engine, workflow([{ id: 's1', task: 'Read https://shop.example.com/prices' }]), AT);
      const widened = { ...base, stamp: { ...(base as { stamp: object }).stamp, hosts: ['shop.example.com', 'elsewhere.example', 42, 'SHOP.example.com.'] } } as PlannedPipeline;
      expect(workflowStampHolds(engine, widened)).toBe(true);
      expect([...(stampedReadHosts(engine, widened) ?? [])]).toEqual(['shop.example.com']);
    });

    it('nothing from a stamp written another way: the owner-stamp copy lists none', () => {
      const { engine } = store();
      const listedBefore = { ...workflow([{ id: 's1', task: 'Read https://shop.example.com/prices' }]), stamp: { hosts: ['shop.example.com'] } } as PlannedPipeline;
      const restamped = withOwnerStamp(engine, listedBefore, AT);
      expect(listed(restamped)).toBeUndefined();
      expect(stampedReadHosts(engine, restamped)).toBeUndefined();
    });
  });

  // Only the confirm from the preview may write a list: the route that showed the hosts. A second
  // caller of the flag, or a second writer of the field, is a stamp the owner was not shown.
  it('only the preview\'s confirm route asks for the list, and only stampCurrent writes it', () => {
    const src = (rel: string): string => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
    const api = src('../server/http-api.ts');
    const withList = [...api.matchAll(/setWorkflowConfirmedAt\(((?:[^()]|\([^()]*\))*)\)/g)].map((m) => m[1]!).filter((args) => /,\s*true\s*$/.test(args.trim()));
    expect(withList).toEqual(['id, new Date().toISOString(), shown.steps, true']);
    const confirmRoute = api.slice(api.indexOf("'/api/workflows/:id/confirm'"), api.indexOf("ownerOnly('stamp a workflow')"));
    expect(confirmRoute).toContain('setWorkflowConfirmedAt(id, new Date().toISOString(), shown.steps, true)');
    for (const rel of ['./workflow-store.ts', './run-history.ts', './workflow-stamp.ts', './workflow-takeover.ts', './workflow-grant.ts', './engine.ts', './pipeline-schema-migration.ts', '../server/http-api.ts', '../tools/builtin/pipeline.ts', '../tools/builtin/update-workflow.ts']) {
      const n = (src(rel).match(/\$\.stamp\.hosts/g) ?? []).length;
      expect(n, rel).toBe(rel === './workflow-store.ts' ? 1 : 0);
    }
  });
});
