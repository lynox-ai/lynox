/**
 * CRM — automatic contact management, interaction logging, and deal pipeline.
 *
 * Creates standard DataStore tables on first use. Hooks into Email (Gmail)
 * to auto-create contacts and log interactions without manual effort.
 *
 * Schema:
 *   contacts:     name, email, phone, company, type, source, channel_id, language, notes
 *   deals:        title, contact_name, value, currency, stage, next_action, due_date
 *   interactions:  contact_name, type, channel, summary, date
 */

import type { DataStore, RowSource, RowStamp } from './data-store.js';
import type { EngineDb } from './engine-db.js';
import { domainToUnicode } from 'node:url';
import { normalizeMailTarget } from './send-target.js';
import { SubjectStore, ambiguityError } from './subject-store.js';
import { reducedErrorText } from './error-egress.js';
import { RelationshipStore } from './relationship-store.js';
import { CRM_CONTACTS, CRM_DEALS, CRM_INTERACTIONS, createParamsOf } from './crm-schema.js';
import type { StampAccess } from './containment.js';
import type { StampReader } from './stamp-read-rule.js';

/**
 * How the CRM writes its tables, for the DataStore's rule on stamped tables: as a writer without
 * a chat, which writes clean tables only. The CRM's tables are never stamped: a chat contained
 * for a store connection creates no table under a CRM name and writes no clean one, and it does
 * not reach the CRM's tools (they are not among the tools such a chat may call).
 */
const CRM_WRITER: StampAccess = { kind: 'headless' };
/**
 * The CRM's own lookup of where a contact came from: refused, not answered "no such table", for a
 * contacts table it may not read, so a caller sees the lookup failed (`StampReader` inHouse).
 */
const CRM_LOOKUP: StampReader = { kind: 'headless', inHouse: true };

// ── Types ──

export interface ContactData {
  name: string;
  email?: string | undefined;
  phone?: string | undefined;
  company?: string | undefined;
  /** lead, customer, partner, prospect, other */
  type?: string | undefined;
  /** email, web, manual */
  source?: string | undefined;
  /** External ID: email address, mail account, etc. */
  channel_id?: string | undefined;
  language?: string | undefined;
  notes?: string | undefined;
  /** Tags for segmentation (e.g. ["vip", "newsletter", "tech"]). Stored as JSON. */
  tags?: string[] | undefined;
}

export interface DealData {
  title: string;
  contact_name: string;
  value?: number | undefined;
  currency?: string | undefined;
  /** lead, qualified, proposal, negotiation, won, lost */
  stage?: string | undefined;
  next_action?: string | undefined;
  due_date?: string | undefined;
}

export interface InteractionData {
  contact_name: string;
  /** message, email, call, meeting, note */
  type: string;
  /** email, web, manual */
  channel: string;
  summary: string;
  date?: string | undefined;
}

export type ContactRecord = ContactData & {
  _id?: number | undefined;
  _created_at?: string | undefined;
  _updated_at?: string | undefined;
};

/**
 * Optional engine.db subject-graph wiring for the CRM (Foundation Rework v2,
 * S1c). When `subjectGraphEnabled` is true and an `engineDb` is supplied, a
 * saved contact is additively mirrored into the subject-graph. Default: inert
 * (prod stays legacy-only until the S2 data migration flips the flag).
 */
export interface CrmSubjectGraphOpts {
  engineDb?: EngineDb | undefined;
  subjectGraphEnabled?: boolean | undefined;
}

/**
 * CRM — contact management, deal pipeline, and interaction logging.
 * Auto-creates schema on first use. All operations are synchronous (SQLite).
 */
export class CRM {
  private readonly ds: DataStore;
  private _initialized = false;
  private readonly engineDb: EngineDb | null;
  private readonly subjectGraphEnabled: boolean;
  private readonly subjectStore: SubjectStore | null;
  private readonly relationshipStore: RelationshipStore | null;

  constructor(dataStore: DataStore, opts?: CrmSubjectGraphOpts) {
    this.ds = dataStore;
    this.engineDb = opts?.engineDb ?? null;
    this.subjectGraphEnabled = opts?.subjectGraphEnabled ?? false;
    if (this.engineDb) {
      this.subjectStore = new SubjectStore(this.engineDb);
      this.relationshipStore = new RelationshipStore(this.engineDb);
    } else {
      this.subjectStore = null;
      this.relationshipStore = null;
    }
  }

  // ── Schema ──

  /**
   * Re-create the CRM's collections after something dropped them, and close the
   * `ensureSchema` latch again in the same call.
   *
   * `ensureSchema` memoises in `_initialized`, and that memo asserts something
   * about ANOTHER store: that the CRM's DataStore collections exist. The Art. 17
   * erasure drops every collection, which made the memo a lie for the rest of the
   * process — every CRM read then threw `Collection "contacts" not found`,
   * including the one inside `GET /api/export`, so a tenant who erased their data
   * could not afterwards export it to check: 500 until a restart. A cache that
   * outlives the thing it describes has to be repaired by whoever destroyed it;
   * nothing else knows it happened.
   *
   * ⚠ It re-ensures rather than only clearing the flag, and that is the whole
   * reason this is one method instead of a setter. `_initialized` is not only a
   * cache — `roles.ts` admits `contacts_search` to the READ-ONLY tool surface with
   * the justification that `ensureSchema` is "a latch already closed during boot;
   * the CRM's DDL is therefore unreachable here". A method that merely re-opened
   * the latch would falsify that sentence for the rest of the process: the next
   * `contacts_search` from a read-only agent would run `CREATE TABLE`. Closing it
   * again inside this synchronous call keeps the latch one-way as far as any other
   * caller can observe, so the read-only surface stays read-only.
   */
  rebuildSchema(): void {
    this._initialized = false;
    try {
      this.ensureSchema();
    } finally {
      // In a `finally`, and the trade is deliberate — but stated correctly, which
      // the first version of this comment was not.
      //
      // `ensureSchema` sets the flag as its LAST statement, so a throw before it
      // (`listCollections` on a locked database, a `createCollection` that hits
      // SQLITE_BUSY) left the latch open **until the next `ensureSchema` that
      // completed**, not for the life of the process — and on a transient lock that
      // next caller was most likely a CRM read, which would have closed the latch
      // and re-created the collections, i.e. done the repair that was wanted. So
      // the old window was narrow and self-healing, not a standing hole.
      //
      // What it was not is BOUNDED by anything. `roles.ts` admits `contacts_search`
      // to the read-only tool surface on the strength of the latch being closed,
      // and a justification that depends on who happens to call next is not a
      // justification. (That nobody can observe the latch open DURING this call
      // rests on `ensureSchema` being fully synchronous — an `await` added to it
      // later would reopen the window silently.) Closing it here makes that
      // sentence unconditional, at a real price:
      // a failed rebuild leaves the memo claiming collections that are
      // missing, so CRM reads — including the one inside `GET /api/export` — throw
      // until a restart. The route reports it (`degraded: ['crm_schema']`) and
      // nobody is told the data survived.
      this._initialized = true;
    }
  }

  /** Ensure CRM tables exist. Idempotent — safe to call multiple times. */
  ensureSchema(): void {
    if (this._initialized) return;

    const existing = new Set(this.ds.listCollections(CRM_WRITER).map(c => c.name));

    if (!existing.has('contacts')) {
      this.ds.createCollection(createParamsOf(CRM_CONTACTS), CRM_WRITER);
    } else {
      // A `contacts` collection already exists. An empty one in any other
      // shape than `CRM_CONTACTS` (an older unique key, older columns) is
      // dropped on boot (`dropEmptyCrmOverlaps`) BEFORE this runs, so it gets
      // recreated above with the email key — the free migration. An empty one
      // in the current shape is kept, so nothing is dropped and recreated on
      // every boot. A NON-empty legacy table (e.g. rows the agent inserted
      // via data_store on older builds, when the prompt still steered to
      // `data_store_insert into contacts`) survives with its original unique
      // key. We do NOT auto-rebuild it (that
      // is a real DataStore migration, the escalation path) — but a silent
      // degradation of the email-identity contract is worse than a visible
      // one, so surface the mismatch in the boot log.
      const info = this.ds.getCollectionInfo('contacts', CRM_WRITER);
      if (info && info.recordCount > 0 && (info.uniqueKey?.join(',') ?? '') !== 'email') {
        process.stderr.write(
          `[lynox] CRM: existing non-empty "contacts" collection has unique key ` +
          `[${info.uniqueKey?.join(', ') ?? '(none)'}], not [email] — contacts_save will ` +
          `dedup on that key until the table is migrated.\n`,
        );
      }
    }

    if (!existing.has('deals')) {
      this.ds.createCollection(createParamsOf(CRM_DEALS), CRM_WRITER);
    }

    if (!existing.has('interactions')) {
      this.ds.createCollection(createParamsOf(CRM_INTERACTIONS), CRM_WRITER);
    }

    this._initialized = true;
  }

  // ── Contacts ──

  /** Find a contact by name, channel_id, or email. Returns null if not found. */
  findContact(query: { name?: string; channel_id?: string; email?: string }): ContactRecord | null {
    this.ensureSchema();
    const filter: Record<string, unknown> = {};
    if (query.name) filter['name'] = query.name;
    else if (query.channel_id) filter['channel_id'] = query.channel_id;
    else if (query.email) filter['email'] = query.email;
    else return null;

    const result = this.ds.queryRecords({ reader: CRM_WRITER, collection: 'contacts', filter, limit: 1 });
    return (result.rows[0] as unknown as ContactRecord | undefined) ?? null;
  }

  /**
   * Where the contact with this address came from (`DataStore.sourceOfRow`), or `null` when
   * there is none. A contact stores its address lower case as typed ({@link upsertContact}), so
   * an international domain may be stored in either form: the address is looked up in every
   * spelling with the same normal form as a send target (`normalizeMailTarget`), the domain as
   * typed, in ASCII and in Unicode. When more than one spelling has a row, the answer is the least
   * trusting, as for several rows of one spelling.
   */
  contactOrigin(email: string): RowSource | null {
    const target = normalizeMailTarget(email);
    if (target === null) return null;
    const at = target.value.lastIndexOf('@');
    const local = target.value.slice(0, at);
    const ascii = target.value.slice(at + 1);
    const spellings = new Set<string>([email.trim().toLowerCase(), target.value, `${local}@${domainToUnicode(ascii)}`]);
    this.ensureSchema();
    const found: RowSource[] = [];
    for (const spelling of spellings) {
      if (spelling.length === 0) continue;
      const source = this.ds.sourceOfRow('contacts', 'email', spelling, CRM_LOOKUP);
      if (source !== null) found.push(source);
    }
    if (found.length === 0) return null;
    const first = found[0]!.writtenBy;
    return {
      writtenBy: found.every(f => f.writtenBy === first) ? first : null,
      untrusted: found.some(f => f.untrusted),
      grants: [...new Set(found.flatMap(f => [...f.grants]))].sort(),
    };
  }

  /**
   * Create or update a contact. Identity is the email address (unique key):
   * saving an existing email updates that contact (even under a new display
   * name); a new email inserts a new contact. Email is normalised to a
   * trimmed lower-case form so dedup and the inbox contact-resolver lookup
   * (which lower-cases on read) agree. A contact without an email is always
   * inserted (NULL emails do not collide) — phone-only dedup is out of scope.
   * `stamp` says where the contact came from (see `RowStamp`). Returns the contact table's
   * counts; the subject-graph mirror below is not in them.
   */
  upsertContact(data: ContactData, stamp: RowStamp): { inserted: number; updated: number; errors: string[] } {
    this.ensureSchema();
    const normalized: ContactData =
      typeof data.email === 'string' && data.email.trim().length > 0
        ? { ...data, email: data.email.trim().toLowerCase() }
        : data;
    const written = this.ds.insertRecords({ collection: 'contacts', records: [normalized as unknown as Record<string, unknown>], stamp }, CRM_WRITER);

    // Foundation Rework v2 (S1c): additively mirror the contact into the
    // engine.db subject-graph behind the flag. Fully isolated — the ds_contacts
    // write above is authoritative; a mirror failure is logged and swallowed so
    // CRM behaviour is never affected. Prod (flag OFF) keeps the legacy path only.
    if (this.subjectGraphEnabled && this.subjectStore && this.relationshipStore) {
      try {
        this._mirrorContactToSubjectGraph(normalized);
      } catch (err: unknown) {
        // Contact name omitted from the log — it is plaintext PII (data minimisation).
        process.stderr.write(
          `[lynox:subject-graph] CRM contact mirror failed: ${err instanceof Error ? err.message : String(err)}\n`,
        );
      }
    }
    return written;
  }

  /**
   * Mirror a contact into the engine.db subject-graph (S1c): the contact → a
   * `person` subject (+ encrypted PersonDetail), its `company` → an
   * `organization` subject, joined by a `works_for` edge. Name-deduped via
   * SubjectStore.findOrCreate — the contact's email identity can't be reused
   * (email is encrypted at rest in engine.db and not queryable), so identity in
   * the graph is canonical name, not email (CRM↔subject is not 1:1 by design).
   * Plaintext PII is passed in; the detail store encrypts at its own boundary.
   * One engine.db transaction; the email-keyed ds_contacts row stays the source
   * of truth through S1.
   */
  private _mirrorContactToSubjectGraph(c: ContactData): void {
    const name = c.name.trim();
    if (!name) return;
    // Non-null by the call-site guard (stores exist iff engineDb does).
    const engine = this.engineDb!;
    const subjects = this.subjectStore!;
    const relationships = this.relationshipStore!;
    engine.getDb().transaction(() => {
      // A contact whose name several people answer to cannot be filed against one of them
      // by guess. Both callers of this mirror SWALLOW the throw and log it (the contact
      // itself is still saved — only the graph mirror is skipped), so the message must
      // carry no names: those log lines promise data minimisation. The transaction rolls
      // back, leaving no half-linked contact behind.
      const person = subjects.findOrCreate({ kind: 'person', name });
      if (person.ambiguous) throw ambiguityError('person', person.candidateIds);
      const personId = person.id;
      if (c.email || c.phone || c.type) {
        subjects.setPersonDetail(personId, { email: c.email, phone: c.phone, type: c.type });
      }
      const company = c.company?.trim();
      if (company) {
        const org = subjects.findOrCreate({ kind: 'organization', name: company });
        if (org.ambiguous) throw ambiguityError('organization', org.candidateIds);
        relationships.createRelationship({ fromSubjectId: personId, toSubjectId: org.id, kind: 'works_for' });
      }
    })();
  }

  /**
   * Foundation Rework v2 (S2 backfill): replay the contact→subject mirror over
   * EVERY existing `ds_contacts` row (the live `upsertContact` only mirrors NEW
   * saves). Reuses the same private `_mirrorContactToSubjectGraph` so the field
   * mapping + enc boundary stay single-sourced with the live path. Idempotent —
   * findOrCreate name-dedup + setPersonDetail merge + the (from,kind,to) edge
   * upsert make a re-run convergent. Requires the subject-graph flag ON + an
   * engineDb (the binary constructs the CRM that way); a no-op otherwise.
   * Returns the number of contacts mirrored. Pages via the DataStore offset (the
   * `listContacts` wrapper has no offset).
   */
  backfillSubjectGraph(opts?: { pageSize?: number | undefined }): { contacts: number } {
    if (!this.subjectGraphEnabled || !this.subjectStore) return { contacts: 0 };
    this.ensureSchema();
    const pageSize = Math.max(1, opts?.pageSize ?? 500);
    let offset = 0;
    let mirrored = 0;
    for (;;) {
      const { rows } = this.ds.queryRecords({ reader: CRM_WRITER, collection: 'contacts', limit: pageSize, offset });
      if (rows.length === 0) break;
      for (const row of rows) {
        try {
          this._mirrorContactToSubjectGraph(row as unknown as ContactData);
          mirrored++;
        } catch (err: unknown) {
          // One malformed row must not abort the batch; the name is plaintext PII,
          // so it is omitted from the log (matches the live upsertContact path). Reduced:
          // a legacy table can hold a number where a string belongs, and Node's type
          // error for it quotes the value (a phone number). This runs in the backfill CLI,
          // where the instance-wide reduction is never on.
          process.stderr.write(
            `[lynox:subject-graph] S2 contact backfill skipped a row: ${reducedErrorText(err)}\n`,
          );
        }
      }
      if (rows.length < pageSize) break;
      offset += pageSize;
    }
    return { contacts: mirrored };
  }

  /** Remove all contacts auto-created from knowledge graph entities. */
  purgeKnowledgeGraphContacts(): number {
    this.ensureSchema();
    return this.ds.deleteRecords({
      collection: 'contacts',
      filter: { source: 'knowledge_graph' },
    }, CRM_WRITER);
  }

  /**
   * Remove one contact by its row id. Returns true when a row was removed.
   *
   * Until this existed the CRM had no removal path of ANY kind: `contacts_save` upserts on
   * email, so a wrong contact could only be overwritten — and only if it HAS an email, since
   * a NULL email never collides and every save inserts another row. A contact the agent
   * researched off a web page has no email as often as not, so "just save it again" was not
   * a repair, it was a duplicate.
   *
   * A hard delete, unlike the durable-knowledge store's `retireEntry`, which supersedes and
   * keeps the row. The reason is what the two hold: a knowledge entry is a claim whose
   * history is worth auditing, while a contact row is a person's name, address and phone —
   * data whose right answer to "remove this" is that it is gone.
   *
   * The interactions and deals keyed to this contact go WITH it, and that is the difference
   * between removing a contact and hiding one. `interactions.summary` is free text about the
   * person — what was discussed, what they wanted — and both collections stay readable by name
   * through their own routes, so leaving them behind would answer "remove this person" by
   * deleting the row that holds their phone number and keeping the notes about them. Re-saving
   * the same name would then silently re-adopt the old history.
   *
   * The engine.db subject mirror (S1c, flag-gated) is deliberately NOT touched. It is
   * additive, and a subject can be referenced by durable knowledge entries written long
   * after the contact; deleting it here would cut those loose to repair one CRM row. A
   * subject with no contact behind it is inert — the focus block renders only pinned
   * knowledge, never contact fields.
   */
  deleteContact(id: number): boolean {
    this.ensureSchema();
    // Read the name BEFORE the row goes: interactions and deals are keyed by name, not by id.
    const result = this.ds.queryRecords({ reader: CRM_WRITER, collection: 'contacts', filter: { _id: id }, limit: 1 });
    const contact = (result.rows[0] as unknown as ContactRecord | undefined) ?? null;
    if (this.ds.deleteRecords({ collection: 'contacts', filter: { _id: id } }, CRM_WRITER) === 0) return false;
    if (contact?.name) {
      // Cascade ONLY when no other contact answers to this name.
      //
      // interactions and deals are keyed by `contact_name`, not by contact id — so the
      // cascade cannot distinguish two people called the same thing. Deleting one Michael
      // Müller took the other one's entire history with it: a surviving contact, silently
      // stripped of every interaction and every deal, with nothing to restore it from. The
      // rows are gone, not orphaned.
      //
      // Checked AFTER the delete, so the departing contact is already out of the count and a
      // genuinely unique name still cascades exactly as before. When the name IS shared, the
      // history stays — attached to a name that still has an owner. Leaving a row behind is
      // recoverable; deleting a third party's data is not, so the tie goes to keeping it.
      const namesakes = this.ds.queryRecords({ reader: CRM_WRITER,
        collection: 'contacts',
        filter: { name: contact.name },
        limit: 1,
      });
      if (namesakes.rows.length === 0) {
        this.ds.deleteRecords({ collection: 'interactions', filter: { contact_name: contact.name } }, CRM_WRITER);
        this.ds.deleteRecords({ collection: 'deals', filter: { contact_name: contact.name } }, CRM_WRITER);
      }
    }
    return true;
  }

  /** List contacts with optional filter. */
  listContacts(filter?: Record<string, unknown>, limit = 50): ContactRecord[] {
    this.ensureSchema();
    const result = this.ds.queryRecords({ reader: CRM_WRITER,
      collection: 'contacts',
      filter,
      sort: [{ field: '_updated_at', order: 'desc' }],
      limit,
    });
    return result.rows as unknown as ContactRecord[];
  }


  // ── Interactions ──

  /** Log an interaction. `stamp` says where it came from (see `RowStamp`). */
  logInteraction(data: InteractionData, stamp: RowStamp): void {
    this.ensureSchema();
    this.ds.insertRecords({
      collection: 'interactions',
      records: [{
        ...data,
        date: data.date ?? new Date().toISOString(),
      }],
      stamp,
    }, CRM_WRITER);
  }

  /**
   * Whether a contact of exactly this name is known: a contact, a deal or an interaction under it.
   * Existence only, nothing of it read, and the schema is not created for the question.
   */
  hasName(name: string): boolean {
    return this.ds.holdsValue('contacts', 'name', name, CRM_WRITER)
      || this.ds.holdsValue('deals', 'contact_name', name, CRM_WRITER)
      || this.ds.holdsValue('interactions', 'contact_name', name, CRM_WRITER);
  }

  /** Get recent interactions for a contact. */
  getInteractions(contactName: string, limit = 20): Array<Record<string, unknown>> {
    this.ensureSchema();
    const result = this.ds.queryRecords({ reader: CRM_WRITER,
      collection: 'interactions',
      filter: { contact_name: contactName },
      sort: [{ field: 'date', order: 'desc' }],
      limit,
    });
    return result.rows;
  }

  // ── Deals ──

  /** Create or update a deal. Uses title + contact_name as unique key. `stamp` says where it came from (see `RowStamp`). */
  upsertDeal(data: DealData, stamp: RowStamp): void {
    this.ensureSchema();
    this.ds.insertRecords({
      collection: 'deals',
      records: [{
        ...data,
        currency: data.currency ?? 'CHF',
        stage: data.stage ?? 'lead',
      }],
      stamp,
    }, CRM_WRITER);
  }

  /** Get all open deals (not won/lost). */
  getOpenDeals(limit = 50): Array<Record<string, unknown>> {
    this.ensureSchema();
    const result = this.ds.queryRecords({ reader: CRM_WRITER,
      collection: 'deals',
      filter: { stage: { $nin: ['won', 'lost'] } },
      sort: [{ field: 'due_date', order: 'asc' }],
      limit,
    });
    return result.rows;
  }

  /** Get deals linked to a specific contact. */
  getDealsForContact(contactName: string, limit = 50): Array<Record<string, unknown>> {
    this.ensureSchema();
    const result = this.ds.queryRecords({ reader: CRM_WRITER,
      collection: 'deals',
      filter: { contact_name: contactName },
      sort: [{ field: '_updated_at', order: 'desc' }],
      limit,
    });
    return result.rows;
  }

  /** Get all deals (optionally filtered by stage). */
  getAllDeals(filter?: Record<string, unknown>, limit = 50): Array<Record<string, unknown>> {
    this.ensureSchema();
    const result = this.ds.queryRecords({ reader: CRM_WRITER,
      collection: 'deals',
      filter: filter && Object.keys(filter).length > 0 ? filter : undefined,
      sort: [{ field: '_updated_at', order: 'desc' }],
      limit,
    });
    return result.rows;
  }

  /**
   * One page of an exhaustive read of contacts or deals, for the data export. Not
   * {@link listContacts} / {@link getAllDeals}: those serve the overview and are
   * capped at 500 by the store. Goes through the CRM rather than straight to the
   * DataStore so the schema is ensured first, like every other CRM read: the
   * constructor creates nothing, so on a CRM whose first read this is, the two
   * collections do not exist yet.
   */
  listForExport(collection: 'contacts' | 'deals', opts: { afterId?: number | undefined; limit: number }): Array<Record<string, unknown>> {
    this.ensureSchema();
    return this.ds.listRecordsForExport({ collection, afterId: opts.afterId, limit: opts.limit, reader: CRM_WRITER });
  }

  /** Get pipeline summary (deal count + total value per stage). */
  getPipelineSummary(): Array<Record<string, unknown>> {
    this.ensureSchema();
    const result = this.ds.queryRecords({ reader: CRM_WRITER,
      collection: 'deals',
      filter: { stage: { $nin: ['won', 'lost'] } },
      aggregate: {
        groupBy: ['stage'],
        metrics: [
          { field: '*', fn: 'count', alias: 'count' },
          { field: 'value', fn: 'sum', alias: 'total_value' },
        ],
      },
    });
    return result.rows;
  }

  // ── Stats ──

  /** Get contact count by type. */
  getContactStats(): Array<Record<string, unknown>> {
    this.ensureSchema();
    const result = this.ds.queryRecords({ reader: CRM_WRITER,
      collection: 'contacts',
      aggregate: {
        groupBy: ['type'],
        metrics: [{ field: '*', fn: 'count', alias: 'count' }],
      },
    });
    return result.rows;
  }

  /** Whether the CRM schema has been initialized. */
  get initialized(): boolean {
    return this._initialized;
  }
}
