import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { DataStore } from './data-store.js';
import { CRM } from './crm.js';
import { EngineDb } from './engine-db.js';
import { SubjectStore } from './subject-store.js';
import { TEST_STAMP } from '../../tests/helpers/row-stamp.js';

function createTmpDir(): string {
  return mkdtempSync(join(tmpdir(), 'lynox-crm-test-'));
}


describe('CRM.rebuildSchema — the latch closes even when the rebuild fails', () => {
  /**
   * `roles.ts` admits `contacts_search` to the READ-ONLY tool surface with the
   * justification that `ensureSchema` is "a latch already closed during boot; the
   * CRM's DDL is therefore unreachable here". `rebuildSchema` opens that latch on
   * purpose — the Art. 17 erasure drops the collections the memo describes — and
   * `ensureSchema` sets the flag as its LAST statement, so a throw before it leaves
   * the latch open and that justification false.
   *
   * The price of closing it anyway is documented at the method: a failed rebuild
   * leaves the memo claiming collections that are missing, so CRM reads throw until
   * a restart. This test pins the choice, because without it moving the assignment
   * out of the `finally` is a surviving mutant.
   */
  it('leaves the schema latch CLOSED after a throwing ensureSchema', () => {
    const exploding = {
      listCollections: (): never => { throw new Error('database is locked'); },
      createCollection: (): never => { throw new Error('unreachable'); },
      dropEmptyCrmOverlaps: (): string[] => [],
    } as unknown as DataStore;
    const crm = new CRM(exploding);

    // Precondition: the latch starts OPEN on a fresh CRM, so "closed afterwards"
    // cannot be satisfied by it never having been touched.
    expect(crm.initialized, 'fixture guard').toBe(false);

    expect(() => { crm.rebuildSchema(); }).toThrow('database is locked');
    expect(crm.initialized, 'an open latch makes the read-only tool surface a DDL path').toBe(true);
  });
});

describe('CRM', () => {
  let tmpDir: string;
  let ds: DataStore;
  let crm: CRM;

  beforeEach(() => {
    tmpDir = createTmpDir();
    ds = new DataStore(join(tmpDir, 'datastore.db'));
    crm = new CRM(ds);
  });

  afterEach(() => {
    try { ds.close(); } catch { /* ok */ }
    rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('ensureSchema', () => {
    it('creates contacts, deals, and interactions tables', () => {
      crm.ensureSchema();
      const collections = ds.listCollections({ kind: 'owner' }).map(c => c.name);
      expect(collections).toContain('contacts');
      expect(collections).toContain('deals');
      expect(collections).toContain('interactions');
    });

    it('is idempotent', () => {
      crm.ensureSchema();
      crm.ensureSchema();
      const collections = ds.listCollections({ kind: 'owner' }).map(c => c.name);
      expect(collections.filter(c => c === 'contacts')).toHaveLength(1);
    });

    it('sets initialized flag', () => {
      expect(crm.initialized).toBe(false);
      crm.ensureSchema();
      expect(crm.initialized).toBe(true);
    });

    it('listForExport as the first read answers empty instead of throwing', () => {
      // The constructor creates nothing; an export that is the CRM's first read
      // must create the collections like every other read does.
      expect(ds.listCollections({ kind: 'owner' }).map(c => c.name), 'fixture guard').not.toContain('contacts');
      expect(crm.listForExport('contacts', { limit: 10 })).toEqual([]);
      expect(crm.listForExport('deals', { limit: 10 })).toEqual([]);
    });
  });

  describe('contacts', () => {
    it('upsertContact returns the contact table\'s counts: inserted, then updated by email', () => {
      expect(crm.upsertContact({ name: 'Dana', email: 'dana@test.com' }, TEST_STAMP)).toMatchObject({ inserted: 1, updated: 0 });
      expect(crm.upsertContact({ name: 'Dana B.', email: 'DANA@test.com' }, TEST_STAMP)).toMatchObject({ inserted: 0, updated: 1 });
    });

    it('upserts and finds a contact by name', () => {
      crm.upsertContact({ name: 'Alice', email: 'alice@test.com', type: 'customer' }, TEST_STAMP);
      const found = crm.findContact({ name: 'Alice' });
      expect(found).not.toBeNull();
      expect(found!.email).toBe('alice@test.com');
      expect(found!.type).toBe('customer');
    });

    it('finds contact by channel_id', () => {
      crm.upsertContact({ name: 'Bob', channel_id: 'mail:bob@example.com', source: 'mail' }, TEST_STAMP);
      const found = crm.findContact({ channel_id: 'mail:bob@example.com' });
      expect(found).not.toBeNull();
      expect(found!.name).toBe('Bob');
    });

    it('finds contact by email', () => {
      crm.upsertContact({ name: 'Carol', email: 'carol@test.com' }, TEST_STAMP);
      const found = crm.findContact({ email: 'carol@test.com' });
      expect(found).not.toBeNull();
      expect(found!.name).toBe('Carol');
    });

    it('returns null for unknown contact', () => {
      crm.ensureSchema();
      expect(crm.findContact({ name: 'Nobody' })).toBeNull();
    });

    it('upserts existing contact on email (updates fields, no duplicate)', () => {
      crm.upsertContact({ name: 'Alice', email: 'alice@acme.com', type: 'lead' }, TEST_STAMP);
      crm.upsertContact({ name: 'Alice', email: 'alice@acme.com', type: 'customer', company: 'Acme' }, TEST_STAMP);
      const found = crm.findContact({ email: 'alice@acme.com' });
      expect(found!.type).toBe('customer');
      expect(found!.company).toBe('Acme');
      expect(crm.listContacts({ email: 'alice@acme.com' })).toHaveLength(1);
    });

    // ── D2: email is the identity (dedup on email, not name) ──

    it('updates the same contact when the email matches but the name changed', () => {
      crm.upsertContact({ name: 'Alice', email: 'a@x.com' }, TEST_STAMP);
      crm.upsertContact({ name: 'Alice Smith', email: 'a@x.com' }, TEST_STAMP);
      const all = crm.listContacts({ email: 'a@x.com' });
      expect(all).toHaveLength(1);
      expect(all[0]!.name).toBe('Alice Smith');
    });

    it('keeps two people with the same name but different emails as distinct contacts', () => {
      crm.upsertContact({ name: 'John Smith', email: 'john1@x.com' }, TEST_STAMP);
      crm.upsertContact({ name: 'John Smith', email: 'john2@x.com' }, TEST_STAMP);
      expect(crm.listContacts({ name: 'John Smith' })).toHaveLength(2);
    });

    it('dedups case-insensitively and stores email lower-cased (round-trips with the resolver lookup)', () => {
      crm.upsertContact({ name: 'Casey', email: 'Casey@Example.COM' }, TEST_STAMP);
      crm.upsertContact({ name: 'Casey C', email: 'casey@example.com' }, TEST_STAMP);
      // The inbox contact-resolver looks up the lower-cased address — it must hit.
      const found = crm.findContact({ email: 'casey@example.com' });
      expect(found).not.toBeNull();
      expect(found!.email).toBe('casey@example.com');
      expect(crm.listContacts({ email: 'casey@example.com' })).toHaveLength(1);
    });

    it('inserts every email-less contact (NULL emails do not collide — phone-only dedup is out of scope)', () => {
      crm.upsertContact({ name: 'Phone Only A', phone: '111' }, TEST_STAMP);
      crm.upsertContact({ name: 'Phone Only B', phone: '222' }, TEST_STAMP);
      expect(crm.listContacts()).toHaveLength(2);
    });

    it('does not crash or rebuild a pre-existing non-empty name-keyed contacts table (graceful degradation)', () => {
      // Simulate a legacy table: rows the agent inserted on an older build,
      // when the prompt steered to `data_store_insert into contacts` (name key).
      // dropEmptyCrmOverlaps would NOT drop it (non-empty), so ensureSchema must
      // tolerate it — no throw, no silent rebuild (a real migration is the
      // escalation path).
      ds.createCollection({
        name: 'contacts',
        scope: { type: 'global', id: '' },
        columns: [{ name: 'name', type: 'string' }, { name: 'email', type: 'string' }],
        uniqueKey: ['name'],
      }, { kind: 'owner' });
      ds.insertRecords({ collection: 'contacts', records: [{ name: 'Legacy', email: 'legacy@x.com' }], stamp: TEST_STAMP }, { kind: 'owner' });

      expect(() => crm.ensureSchema()).not.toThrow();
      // The legacy key survives (degrades to name-dedup) rather than being
      // silently rebuilt under the agent's data.
      expect(ds.getCollectionInfo('contacts', { kind: 'owner' })!.uniqueKey).toEqual(['name']);
    });

    it('lists contacts sorted by last update', () => {
      crm.upsertContact({ name: 'Alice', type: 'customer' }, TEST_STAMP);
      crm.upsertContact({ name: 'Bob', type: 'lead' }, TEST_STAMP);
      const list = crm.listContacts();
      expect(list).toHaveLength(2);
    });

    it('lists contacts with filter', () => {
      crm.upsertContact({ name: 'Alice', type: 'customer' }, TEST_STAMP);
      crm.upsertContact({ name: 'Bob', type: 'lead' }, TEST_STAMP);
      const leads = crm.listContacts({ type: 'lead' });
      expect(leads).toHaveLength(1);
      expect(leads[0]!.name).toBe('Bob');
    });
  });

  describe('deleteContact', () => {
    it('THE POINT: a wrong contact can be removed at all', () => {
      // Before this the CRM had NO removal path. `contacts_save` upserts on email, so a wrong
      // row could only be overwritten — and only if it has one.
      crm.upsertContact({ name: 'Wrong Person', email: 'wrong@example.com', source: 'agent' }, TEST_STAMP);
      const [row] = crm.listContacts();
      expect(row?._id).toBeDefined();
      expect(crm.deleteContact(row!._id!)).toBe(true);
      expect(crm.listContacts()).toHaveLength(0);
    });

    it('removes ONLY the named row', () => {
      // A filter that matched more than the id would take the neighbours with it.
      crm.upsertContact({ name: 'Keep Me', email: 'keep@example.com', source: 'agent' }, TEST_STAMP);
      crm.upsertContact({ name: 'Drop Me', email: 'drop@example.com', source: 'agent' }, TEST_STAMP);
      const drop = crm.listContacts().find(c => c.name === 'Drop Me')!;
      crm.deleteContact(drop._id!);
      const left = crm.listContacts();
      expect(left).toHaveLength(1);
      expect(left[0]?.name).toBe('Keep Me');
    });

    it('reports false for an id that is not there, instead of pretending', () => {
      expect(crm.deleteContact(999_999)).toBe(false);
    });

    it('removes an EMAIL-LESS contact — the case re-saving could never repair', () => {
      // A NULL email never collides, so every re-save inserted another row. Lead research
      // produces exactly these.
      crm.upsertContact({ name: 'Researched Lead', company: 'Some Clinic', source: 'agent_external' }, TEST_STAMP);
      const row = crm.listContacts()[0]!;
      expect(crm.deleteContact(row._id!)).toBe(true);
      expect(crm.listContacts()).toHaveLength(0);
    });

    it('takes the interactions and deals with it', () => {
      // Otherwise "remove this person" deletes the row holding their phone number and keeps
      // the notes ABOUT them — `interactions.summary` is free text on what was discussed, and
      // both collections stay readable by name through their own routes.
      crm.upsertContact({ name: 'Alte Kundin', email: 'alt@example.com', source: 'agent' }, TEST_STAMP);
      crm.logInteraction({ contact_name: 'Alte Kundin', type: 'call', summary: 'Wollte einen Termin im Herbst' }, TEST_STAMP);
      crm.upsertDeal({ title: 'Beratung', contact_name: 'Alte Kundin', value: 900, stage: 'proposal' }, TEST_STAMP);
      expect(crm.getInteractions('Alte Kundin')).toHaveLength(1);
      expect(crm.getDealsForContact('Alte Kundin')).toHaveLength(1);

      const row = crm.listContacts().find(c => c.name === 'Alte Kundin')!;
      expect(crm.deleteContact(row._id!)).toBe(true);
      expect(crm.getInteractions('Alte Kundin')).toHaveLength(0);
      expect(crm.getDealsForContact('Alte Kundin')).toHaveLength(0);
    });

    it('leaves another contact\'s interactions and deals alone', () => {
      // The cascade is keyed by NAME, so a filter that is too loose takes the neighbours' history.
      crm.upsertContact({ name: 'Geht Weg', email: 'weg@example.com', source: 'agent' }, TEST_STAMP);
      crm.upsertContact({ name: 'Bleibt Da', email: 'bleibt@example.com', source: 'agent' }, TEST_STAMP);
      crm.logInteraction({ contact_name: 'Geht Weg', type: 'call', summary: 'a' }, TEST_STAMP);
      crm.logInteraction({ contact_name: 'Bleibt Da', type: 'call', summary: 'b' }, TEST_STAMP);
      crm.upsertDeal({ title: 'D1', contact_name: 'Bleibt Da', value: 100, stage: 'lead' }, TEST_STAMP);

      const row = crm.listContacts().find(c => c.name === 'Geht Weg')!;
      crm.deleteContact(row._id!);
      expect(crm.getInteractions('Bleibt Da')).toHaveLength(1);
      expect(crm.getDealsForContact('Bleibt Da')).toHaveLength(1);
    });

    it('keeps a NAMESAKE\'s interactions and deals — the case the neighbour test cannot see', () => {
      // The test above passes with different names, which is the easy half. `interactions` and
      // `deals` are keyed by `contact_name`, so two people called the same thing share one key
      // and the cascade cannot tell them apart — it deleted the survivor's entire history.
      // Not orphaned rows: gone, with nothing to restore them from. Common name, one duplicate
      // cleaned up, a real customer's record silently emptied.
      crm.upsertContact({ name: 'Michael Müller', email: 'michael@firma-a.ch', source: 'agent' }, TEST_STAMP);
      crm.upsertContact({ name: 'Michael Müller', email: 'michael@firma-b.ch', source: 'agent' }, TEST_STAMP);
      crm.logInteraction({ contact_name: 'Michael Müller', type: 'call', summary: 'Angebot besprochen' }, TEST_STAMP);
      crm.upsertDeal({ title: 'Wartung', contact_name: 'Michael Müller', value: 4200, stage: 'proposal' }, TEST_STAMP);

      const both = crm.listContacts().filter(c => c.name === 'Michael Müller');
      expect(both).toHaveLength(2);
      expect(crm.deleteContact(both[0]!._id!)).toBe(true);

      // The other Michael Müller is still a contact, so the history still has an owner.
      expect(crm.listContacts().filter(c => c.name === 'Michael Müller')).toHaveLength(1);
      expect(crm.getInteractions('Michael Müller')).toHaveLength(1);
      expect(crm.getDealsForContact('Michael Müller')).toHaveLength(1);
    });

    it('cascades once the LAST namesake goes', () => {
      // The other direction, and it has to be stated: a guard that keeps history whenever a
      // name was ever shared would leak rows forever. Deleting the second of two identical
      // names leaves no owner, so the cascade must fire — the test above is satisfied by a
      // cascade that never runs at all.
      crm.upsertContact({ name: 'Michael Müller', email: 'michael@firma-a.ch', source: 'agent' }, TEST_STAMP);
      crm.upsertContact({ name: 'Michael Müller', email: 'michael@firma-b.ch', source: 'agent' }, TEST_STAMP);
      crm.logInteraction({ contact_name: 'Michael Müller', type: 'call', summary: 'Angebot besprochen' }, TEST_STAMP);
      crm.upsertDeal({ title: 'Wartung', contact_name: 'Michael Müller', value: 4200, stage: 'proposal' }, TEST_STAMP);

      for (const c of crm.listContacts().filter(c => c.name === 'Michael Müller')) {
        crm.deleteContact(c._id!);
      }
      expect(crm.getInteractions('Michael Müller')).toHaveLength(0);
      expect(crm.getDealsForContact('Michael Müller')).toHaveLength(0);
    });

    it('touches nothing when the id was not there', () => {
      crm.upsertContact({ name: 'Unbeteiligt', email: 'u@example.com', source: 'agent' }, TEST_STAMP);
      crm.logInteraction({ contact_name: 'Unbeteiligt', type: 'call', summary: 'x' }, TEST_STAMP);
      expect(crm.deleteContact(999_999)).toBe(false);
      expect(crm.listContacts()).toHaveLength(1);
      expect(crm.getInteractions('Unbeteiligt')).toHaveLength(1);
    });
  });

  describe('subject-graph mirror', () => {
    it('logs an ambiguous-name failure WITHOUT the contact name (data minimisation)', () => {
      // The mirror's catch writes `err.message` to stderr under an explicit promise that
      // the contact name is omitted as plaintext PII. An error carrying the colliding
      // names breaks that promise silently — it did, and only a mutation caught it, so
      // the PATH is asserted here rather than the helper in isolation.
      const engineDb = new EngineDb(join(tmpDir, 'engine.db'), '');
      const graphCrm = new CRM(ds, { engineDb, subjectGraphEnabled: true });
      graphCrm.ensureSchema();
      const subjects = new SubjectStore(engineDb);
      subjects.findOrCreate({ kind: 'person', name: 'Anna Meier', aliases: ['Meier'] });
      subjects.findOrCreate({ kind: 'person', name: 'Bernd Meier', aliases: ['Meier'] });

      const written: string[] = [];
      const orig = process.stderr.write.bind(process.stderr);
      process.stderr.write = ((chunk: string | Uint8Array): boolean => {
        written.push(String(chunk)); return true;
      }) as typeof process.stderr.write;
      try {
        graphCrm.upsertContact({ name: 'Meier', email: 'meier@example.test' }, TEST_STAMP);
      } finally {
        process.stderr.write = orig;
        engineDb.close();
      }

      const log = written.join('');
      expect(log).toContain('mirror failed');        // it DID hit the ambiguous path
      expect(log).not.toContain('Meier');            // ...without naming anyone
      expect(log).not.toContain('Anna');
      // and the contact itself was still saved — only the graph edge was skipped
      expect(graphCrm.listContacts().some(c => c.name === 'Meier')).toBe(true);
    });

    it('holds the same promise for the COMPANY branch, not just the person one', () => {
      // The mirror resolves two names: the contact and its company. Both go through the
      // same log, so both need the name-free error — and asserting only the person branch
      // left the company one revertible with the whole suite green.
      const engineDb = new EngineDb(join(tmpDir, 'engine-org.db'), '');
      const graphCrm = new CRM(ds, { engineDb, subjectGraphEnabled: true });
      graphCrm.ensureSchema();
      const subjects = new SubjectStore(engineDb);
      subjects.findOrCreate({ kind: 'organization', name: 'Nordwerk Bau AG', aliases: ['Nordwerk'] });
      subjects.findOrCreate({ kind: 'organization', name: 'Nordwerk Handel AG', aliases: ['Nordwerk'] });

      const written: string[] = [];
      const orig = process.stderr.write.bind(process.stderr);
      process.stderr.write = ((chunk: string | Uint8Array): boolean => {
        written.push(String(chunk)); return true;
      }) as typeof process.stderr.write;
      try {
        // an UNambiguous person, so only the company lookup can be the one that fails
        graphCrm.upsertContact({ name: 'Rita Fuchs', company: 'Nordwerk', email: 'rita@example.test' }, TEST_STAMP);
      } finally {
        process.stderr.write = orig;
        engineDb.close();
      }

      const log = written.join('');
      expect(log).toContain('mirror failed');
      expect(log).not.toContain('Nordwerk');
    });
  });

  describe('interactions', () => {
    it('logs and retrieves interactions', () => {
      crm.upsertContact({ name: 'Alice' }, TEST_STAMP);
      crm.logInteraction({ contact_name: 'Alice', type: 'message', channel: 'chat', summary: 'Asked about pricing' }, TEST_STAMP);
      crm.logInteraction({ contact_name: 'Alice', type: 'email', channel: 'email', summary: 'Sent proposal' }, TEST_STAMP);

      const interactions = crm.getInteractions('Alice');
      expect(interactions).toHaveLength(2);
    });

    it('sets date automatically', () => {
      crm.upsertContact({ name: 'Bob' }, TEST_STAMP);
      crm.logInteraction({ contact_name: 'Bob', type: 'call', channel: 'manual', summary: 'Follow-up call' }, TEST_STAMP);
      const interactions = crm.getInteractions('Bob');
      expect(interactions[0]!['date']).toBeTruthy();
    });
  });

  describe('deals', () => {
    it('creates and retrieves open deals', () => {
      crm.upsertDeal({ title: 'Pro Package', contact_name: 'Alice', value: 4800, stage: 'proposal' }, TEST_STAMP);
      crm.upsertDeal({ title: 'Basic Package', contact_name: 'Bob', value: 960, stage: 'lead' }, TEST_STAMP);

      const open = crm.getOpenDeals();
      expect(open).toHaveLength(2);
    });

    it('upserts deal by title + contact_name', () => {
      crm.upsertDeal({ title: 'Pro', contact_name: 'Alice', value: 4800, stage: 'proposal' }, TEST_STAMP);
      crm.upsertDeal({ title: 'Pro', contact_name: 'Alice', value: 4800, stage: 'negotiation' }, TEST_STAMP);

      const open = crm.getOpenDeals();
      expect(open).toHaveLength(1);
      expect(open[0]!['stage']).toBe('negotiation');
    });

    it('excludes won/lost from open deals', () => {
      crm.upsertDeal({ title: 'Won Deal', contact_name: 'Alice', value: 1000, stage: 'won' }, TEST_STAMP);
      crm.upsertDeal({ title: 'Open Deal', contact_name: 'Bob', value: 2000, stage: 'qualified' }, TEST_STAMP);

      const open = crm.getOpenDeals();
      expect(open).toHaveLength(1);
      expect(open[0]!['title']).toBe('Open Deal');
    });

    it('defaults to CHF currency and lead stage', () => {
      crm.upsertDeal({ title: 'Test', contact_name: 'Alice' }, TEST_STAMP);
      const deals = crm.getOpenDeals();
      expect(deals[0]!['currency']).toBe('CHF');
      expect(deals[0]!['stage']).toBe('lead');
    });
  });

  describe('pipeline summary', () => {
    it('returns deal count and total value per stage', () => {
      crm.upsertDeal({ title: 'A', contact_name: 'Alice', value: 1000, stage: 'lead' }, TEST_STAMP);
      crm.upsertDeal({ title: 'B', contact_name: 'Bob', value: 2000, stage: 'lead' }, TEST_STAMP);
      crm.upsertDeal({ title: 'C', contact_name: 'Carol', value: 5000, stage: 'proposal' }, TEST_STAMP);

      const summary = crm.getPipelineSummary();
      expect(summary.length).toBeGreaterThanOrEqual(2);

      const leadStage = summary.find(s => s['stage'] === 'lead');
      expect(leadStage).toBeDefined();
      expect(leadStage!['count']).toBe(2);
      expect(leadStage!['total_value']).toBe(3000);
    });
  });

  describe('contact stats', () => {
    it('returns count by type', () => {
      crm.upsertContact({ name: 'A', type: 'customer' }, TEST_STAMP);
      crm.upsertContact({ name: 'B', type: 'customer' }, TEST_STAMP);
      crm.upsertContact({ name: 'C', type: 'lead' }, TEST_STAMP);

      const stats = crm.getContactStats();
      const customers = stats.find(s => s['type'] === 'customer');
      expect(customers!['count']).toBe(2);
    });
  });

  describe('hasName', () => {
    it('says whether a contact, a deal or an interaction carries exactly that name, reading no field of it and creating nothing', () => {
      // Asked before the CRM has a schema: no, and no collection is created for the question.
      expect(crm.hasName('Dana')).toBe(false);
      expect(ds.listCollections({ kind: 'owner' }).map((c) => c.name)).not.toContain('contacts');
      crm.upsertContact({ name: 'Dana' }, TEST_STAMP);
      crm.upsertDeal({ title: 'Offer', contact_name: 'Eli' }, TEST_STAMP);
      crm.logInteraction({ contact_name: 'Finn', type: 'call', channel: 'manual', summary: 'x' }, TEST_STAMP);
      const db = (ds as unknown as { db: { prepare(sql: string): unknown } }).db;
      const prepare = db.prepare.bind(db);
      const prepared: string[] = [];
      const spy = vi.spyOn(db, 'prepare').mockImplementation((sql: string) => { prepared.push(sql); return prepare(sql); });
      try {
        expect([crm.hasName('Dana'), crm.hasName('Eli'), crm.hasName('Finn')]).toEqual([true, true, true]);
        // Exactly: another case, a space at the end, a name nobody carries.
        expect([crm.hasName('dana'), crm.hasName('Dana '), crm.hasName('Gus')]).toEqual([false, false, false]);
      } finally {
        spy.mockRestore();
      }
      // Each question reads a collection's description, its stamp (the read rule) and whether a row
      // is there, nothing else.
      expect(prepared.length).toBeGreaterThan(0);
      for (const sql of prepared) {
        expect(sql, sql).toMatch(/^(SELECT \* FROM ds_collections WHERE name = \?|SELECT stamp_json FROM collection_stamps WHERE collection = \?|SELECT 1 FROM "ds_(contacts|deals|interactions)" WHERE "(name|contact_name)" = \? LIMIT 1)$/);
      }
      // A collection or column name not of the stored form is not put into a query at all.
      prepared.length = 0;
      const again = vi.spyOn(db, 'prepare').mockImplementation((sql: string) => { prepared.push(sql); return prepare(sql); });
      try {
        expect(ds.holdsValue('contacts" WHERE 1=1 --', 'name', 'Dana', { kind: 'owner' })).toBe(false);
        expect(ds.holdsValue('contacts', 'name" OR 1=1 --', 'Dana', { kind: 'owner' })).toBe(false);
        expect(prepared).toEqual([]);
      } finally {
        again.mockRestore();
      }
    });
  });
});
