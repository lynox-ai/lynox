import type { ToolEntry, DataStoreColumnDef, DataStoreSort, DataStoreMetric } from '../../types/index.js';
import { parseScopeString } from '../../core/scope-resolver.js';
import { getErrorMessage } from '../../core/utils.js';
import { channels } from '../../core/observability.js';
import { NAME_DEDUPED_SUBJECT_KINDS } from '../../core/subject-store.js';
import { compose, engineText, renderFence } from '../../core/data-boundary.js';
import { newCollectionId, rowStampOf } from '../../core/data-store.js';
import { ifCounts, ifRemovedIds, ifReturned, ifTrue, withInstanceWrite } from '../../core/instance-trail.js';
import { stampWriterOf } from './private-thread.js';
import { StampedReadRefused } from '../../core/stamp-read-rule.js';
import { consentMeta, consentOptions, consentRefusal, decideConsent } from '../../core/consent-ask.js';
import { isOwnerPrincipal } from '../../core/request-principal.js';
import { hasInvisibleCharacters } from '../../core/vault-name-bindings.js';
import { singleLine } from '../../core/prompt-value.js';
import { OVERWRITE_DIALOG, type OverwriteDialog } from '../dialog-text.js';
import type { IAgent, OverwriteTally } from '../../types/index.js';

// DataStore accessed via agent.toolContext.dataStore

// === data_store_create ===

// A `subject` column resolves rows BY NAME, so it may only link to the
// name-deduped kinds (single runtime source of truth in `core/subject-store`);
// engagement/other are excluded — they'd mint a new subject per insert.

interface CreateInput {
  name: string;
  columns: Array<{ name: string; type: string; unique?: boolean | undefined; subjectKind?: string | undefined; role?: string | undefined }>;
  unique_key?: string[] | undefined;
  scope?: string | undefined;
  description?: string | undefined;
}

export const dataStoreCreateTool: ToolEntry<CreateInput> = {
  undo: 'compensatable',
  definition: {
    name: 'data_store_create',
    description: 'Set up a table for structured, quantitative data — metrics, KPIs, records with typed columns. Data persists across sessions. NOT for qualitative knowledge or preferences (use memory_store).',
    eager_input_streaming: true,
    input_schema: {
      type: 'object' as const,
      properties: {
        name: { type: 'string', description: 'Table name (lowercase, a-z0-9_, max 63 chars). E.g. "google_ads_kpis"' },
        columns: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string', description: 'Column name (lowercase, a-z0-9_)' },
              type: { type: 'string', enum: ['string', 'number', 'date', 'boolean', 'json', 'subject'], description: 'Column data type. Use "subject" to link rows to a real person/company/project in the knowledge graph — requires subjectKind.' },
              unique: { type: 'boolean', description: 'Enforce unique values for this column' },
              subjectKind: { type: 'string', enum: [...NAME_DEDUPED_SUBJECT_KINDS], description: 'REQUIRED for a "subject" column: which kind to link — person, organization, product, or service (kinds that dedup by name).' },
              role: { type: 'string', enum: ['occurred_at'], description: 'Mark this date column as when the record occurred (event time, e.g. invoice date), not insert time. Max one per table.' },
            },
            required: ['name', 'type'],
          },
          description: 'Column definitions',
        },
        unique_key: {
          type: 'array',
          items: { type: 'string' },
          description: 'Composite unique key for upsert. E.g. ["campaign", "date"] — inserts with matching key update instead. Bulk runs need a one-column key, not a subject column: rows with their own id get it, e.g. ["sku"].',
        },
        scope: { type: 'string', description: 'Scope as "type:id" (e.g. "client:acme"). Default: project scope.' },
        description: { type: 'string', description: 'Human-readable description of the table' },
      },
      required: ['name', 'columns'],
    },
  },
  handler: async (input: CreateInput, agent): Promise<string> => {
    const storeRef = agent.toolContext.dataStore;
    if (!storeRef) return 'DataStore not available.';

    try {
      const scope = (input.scope ? parseScopeString(input.scope) : undefined) ?? { type: 'context' as const, id: '' };

      // A `subject` column links rows to a real subject in the knowledge graph.
      // The kind is part of dedup identity — resolving a company column as
      // "person" would mint a duplicate that never merges with the org subject —
      // AND a subject column resolves BY NAME, so only the name-deduped kinds are
      // valid (engagement/other would mint a fresh subject per insert). Demand a
      // valid subjectKind up front rather than silently defaulting.
      for (const c of input.columns) {
        if (c.type === 'subject') {
          if (!c.subjectKind) {
            return `Column "${c.name}" has type "subject" but no subjectKind. Add subjectKind (one of: ${NAME_DEDUPED_SUBJECT_KINDS.join(', ')}) so the linked subject is created with the correct identity.`;
          }
          if (!(NAME_DEDUPED_SUBJECT_KINDS as readonly string[]).includes(c.subjectKind)) {
            return `Column "${c.name}": subjectKind "${c.subjectKind}" is not valid for a subject column. Use one of: ${NAME_DEDUPED_SUBJECT_KINDS.join(', ')} (kinds that dedup by name).`;
          }
        }
      }

      const columns: DataStoreColumnDef[] = input.columns.map(c => ({
        name: c.name,
        type: c.type as DataStoreColumnDef['type'],
        unique: c.unique,
        ...(c.type === 'subject' ? { subjectKind: c.subjectKind as DataStoreColumnDef['subjectKind'] } : {}),
        // Carry only the valid literal; an out-of-enum role is dropped, and role on
        // a non-date column is rejected by the store's _validateOccurredAtRole.
        ...(c.role === 'occurred_at' ? { role: 'occurred_at' as const } : {}),
      }));

      // Decided once, here: the row names this id and the store writes exactly it, or fails to
      // create the table. Without the column (an older file before its boot migration), or when
      // that cannot be told, the row names the kind only and the store decides on its own.
      let collectionId: string | undefined;
      try { if (storeRef.hasCollectionIdColumn()) collectionId = newCollectionId(); } catch { collectionId = undefined; }
      return withInstanceWrite(agent, { site: 'data_store_create#create', kind: 'create', store: 'data_store', target: () => [['collection', collectionId]], main: ['create'] }, (w) => {
        const info = w.run('create', () => storeRef.createCollection({
          name: input.name,
          scope,
          columns,
          uniqueKey: input.unique_key,
          collectionId,
        }, stampWriterOf(agent)), ifReturned);

        // Publish for Knowledge Graph bridge (collection registration)
        channels.dataStoreInsert.publish({
          event: 'collection_created',
          collection: input.name,
          columns,
          scopeType: scope.type,
          scopeId: scope.id,
        });

        const colDesc = info.columns.map(c => `${c.name} (${c.type}${c.unique ? ', unique' : ''})`).join(', ');
        const ukDesc = info.uniqueKey ? ` | Unique key: [${info.uniqueKey.join(', ')}]` : '';
        const keyCol = info.uniqueKey?.length === 1 ? info.columns.find(c => c.name === info.uniqueKey![0]) : undefined;
        const bulkNote = keyCol && keyCol.type !== 'subject'
          ? ''
          : ' This table has no single-column key that is not a subject column, so a bulk run cannot change its rows: say so before offering a preview or an approval of such a change.';
        return `Created collection "${info.name}" with columns: ${colDesc}${ukDesc}. Scope: ${info.scopeType}${info.scopeId ? ':' + info.scopeId : ''}. Entities will be automatically linked for cross-referencing.${bulkNote}`;
      });
    } catch (err) {
      return `Error working with data table: ${getErrorMessage(err)}`;
    }
  },
};

// === data_store_insert ===

interface InsertInput {
  collection: string;
  records: Record<string, unknown>[];
}

export const dataStoreInsertTool: ToolEntry<InsertInput> = {
  undo: 'restorable',
  definition: {
    name: 'data_store_insert',
    description: 'Add or update rows in a data table. Cleans up duplicates automatically when a unique key is set. Max 1000 rows per call.',
    eager_input_streaming: true,
    input_schema: {
      type: 'object' as const,
      properties: {
        collection: { type: 'string', description: 'Table name' },
        records: {
          type: 'array',
          items: { type: 'object' },
          description: 'Records to insert. Fields must match table schema.',
        },
      },
      required: ['collection', 'records'],
    },
  },
  handler: async (input: InsertInput, agent): Promise<string> => {
    const storeRef = agent.toolContext.dataStore;
    if (!storeRef) return 'DataStore not available.';

    try {
      // Counted, decided and written with no await between them, so two calls of one run cannot
      // both pass on the same count; an ask awaits the owner, then counts again before writing.
      const gate = overwriteGate(agent, storeRef, input);
      if (typeof gate === 'string') return gate;
      if (gate !== null) {
        // The rows asked about are counted for the run while the question is open, so another
        // call of the run is decided on them; a refusal gives them back.
        const tally = overwriteTally(agent);
        const refuse = (text: string): string => { tally.count -= gate.shown.count; return text; };
        if (agent.runSignal?.aborted) return refuse(`Blocked: nothing was written to "${input.collection}" — the run was stopped before the owner could be asked.`);
        const answer = await agent.promptUser!(OVERWRITE_DIALOG[agent.dialogLanguage ?? 'en'].tableRows(gate.shown), consentOptions('guard'), consentMeta('guard'));
        const outcome = decideConsent('guard', answer);
        if (outcome !== 'allow') {
          return refuse(consentRefusal(outcome, `Blocked: nothing was written to "${input.collection}" — the owner did not allow overwriting ${gate.shown.count} existing row(s).`));
        }
        const again = storeRef.overwritesOf({ collection: input.collection, records: input.records }, stampWriterOf(agent));
        if (again !== null && again.count > gate.shown.count) {
          return refuse(`Blocked: nothing was written to "${input.collection}" — more of its rows exist now than when the owner was asked (${again.count}, not ${gate.shown.count}). Ask again.`);
        }
        tally.count += (again?.count ?? 0) - gate.shown.count;
      }
      return withInstanceWrite(agent, { site: 'data_store_insert#save', kind: 'save', store: 'data_store', target: () => [['collection', storeRef.collectionIdOf(input.collection)]], main: ['insert'] }, (w) => {
        const result = w.run('insert', () => storeRef.insertRecords({
          collection: input.collection,
          records: input.records,
          stamp: rowStampOf(agent),
        }, stampWriterOf(agent)), ifCounts);

        // Counts only: the channel is process-wide, so a record published here would reach
        // every listener without its source stamp and outside an erasure.
        if (result.inserted > 0 || result.updated > 0) {
          channels.dataStoreInsert.publish({
            event: 'records_inserted',
            collection: input.collection,
            inserted: result.inserted,
            updated: result.updated,
          });
        }

        const parts: string[] = [];
        if (result.inserted > 0) parts.push(`Inserted ${result.inserted}`);
        if (result.updated > 0) parts.push(`updated ${result.updated}`);
        const summary = parts.length > 0
          ? `${parts.join(', ')} record(s) into ${input.collection}.`
          : `No records changed in ${input.collection}.`;

        if (result.errors.length > 0) {
          return `${summary}\nWarnings:\n${result.errors.join('\n')}`;
        }
        return summary;
      });
    } catch (err) {
      return `Error working with data table: ${getErrorMessage(err)}`;
    }
  },
};

/**
 * Existing rows one run may overwrite through `data_store_insert` before the owner is asked, summed
 * over all its calls. Set, not measured: one tenth of what a single call may write, so one full
 * call is already asked; re-measure by how many runs are held. Exactly this many still go.
 */
export const OVERWRITE_HOLD_THRESHOLD = 100;

const SHOWN_VALUE_MAX = 80;
const shownValue = (v: string): string => (v.length > SHOWN_VALUE_MAX ? `${v.slice(0, SHOWN_VALUE_MAX - 1)}…` : v);

/**
 * Whether this call may write now (null), must not (the refusal), or needs the owner's yes first
 * (what the question shows). A call that overwrites no existing row always goes, and so does one
 * that keeps the run at or under {@link OVERWRITE_HOLD_THRESHOLD}; the rows it overwrites are
 * counted for the run here, before it writes, so a second call of the run is decided on them.
 * Above it, only the owner, in a run someone is watching, is asked; any other run writes nothing.
 */
function overwriteGate(agent: IAgent, store: NonNullable<IAgent['toolContext']['dataStore']>, input: InsertInput): string | null | { shown: Parameters<OverwriteDialog['tableRows']>[0] } {
  const found = store.overwritesOf({ collection: input.collection, records: input.records }, stampWriterOf(agent));
  // A table that does not exist, or is not this writer's, is answered by the insert itself.
  if (found === null || found.count === 0) return null;
  const tally = overwriteTally(agent);
  const before = tally.count;
  if (before + found.count <= OVERWRITE_HOLD_THRESHOLD) {
    tally.count = before + found.count;
    return null;
  }
  const total = before + found.count;
  const given = found.keys.map((k) => k.map((v) => String(v)));
  // On the values as given: the shown form below drops what cannot be seen, and the owner would
  // allow a key other than the one written. Such a call is held in the chat too.
  const unshowable = [input.collection, ...found.named, ...found.emptied, ...given.flat()].some(hasInvisibleCharacters);
  const nothing = `Blocked: nothing was written to "${input.collection}". This call would overwrite ${found.count} existing row(s), and this run would then have overwritten ${total}, more than the ${OVERWRITE_HOLD_THRESHOLD} it may without the owner's yes.`;
  if (!isOwnerPrincipal(agent.principal)) {
    noteHeldOverwrite(tally, input.collection, found.count, total, unshowable);
    return `${nothing} Only the owner can allow it, in the chat.`;
  }
  if (agent.autonomy === 'autonomous' || !agent.promptUser) {
    noteHeldOverwrite(tally, input.collection, found.count, total, unshowable);
    return `${nothing} No one can be asked in this run. To do it, the owner runs it in the chat and answers the question there.`;
  }
  if (unshowable) {
    noteHeldOverwrite(tally, input.collection, found.count, total, unshowable);
    return `${nothing} Its table, columns or keys hold characters that cannot be shown to the owner, so the owner cannot be asked.`;
  }
  const keys = given.map((k) => shownValue(k.map((v) => singleLine(v).trim()).join(' / ')));
  tally.count = total;
  return { shown: { table: input.collection, count: found.count, before, threshold: OVERWRITE_HOLD_THRESHOLD, named: found.named, emptied: found.emptied, keys } };
}

/** The run's tally of overwritten rows: the one its counters carry (a Session run's, a workflow
 *  run's), made here only for an agent whose counters came without one. */
function overwriteTally(agent: IAgent): OverwriteTally {
  return (agent.sessionCounters.dataStoreOverwrites ??= { count: 0 });
}

/** One line per call held for the owner: how many rows, never which. Counts how often runs are held.
 *  The table and its rows go into the run's tally, for the cause its trigger card shows. */
function noteHeldOverwrite(tally: OverwriteTally, table: string, count: number, total: number, unshowable: boolean): void {
  (tally.held ??= []).push({ table, rows: count, ...(unshowable ? { unshowable: true as const } : {}) });
  process.stderr.write(`[lynox:data-store] held a run's overwrite of existing table rows: ${count} in the call, ${total} in the run\n`);
}

/** The sentence `data_store_insert` carries while bulk runs are on. On a local engine one preset
 *  model wrote a user's change of several existing rows itself, without preview or approval, in
 *  5 of 7 runs; with this sentence it planned a bulk run in 6 of 6. */
export const INSERT_BULK_ROUTING_NOTE = 'When the user asks you to change values in rows that already exist and more than one row changes, ' +
  'plan it with bulk_plan instead, even if they did not ask for a preview: they see each row\'s before and after and approve it outside this chat.';

/** `data_store_insert` for a run that also holds bulk_plan: same handler, the description names
 *  bulk_plan. Its own object; the shared definition above is never changed. */
export const dataStoreInsertBulkTool: ToolEntry<InsertInput> = {
  ...dataStoreInsertTool,
  definition: {
    ...dataStoreInsertTool.definition,
    description: `${dataStoreInsertTool.definition.description} ${INSERT_BULK_ROUTING_NOTE}`,
  },
};

/**
 * The definition of `data_store_insert` to send in a request: the one that names bulk_plan when the
 * same request offers bulk_plan, the plain one when it does not. Decided where the request is built,
 * after the tools the run keeps back (disabled tools, a mandate's lock) are removed, so the sentence
 * reaches no request without bulk_plan. Matched by the definition object, which a wrapped entry
 * (`wrapHandler`) keeps; any other definition under that name is returned as it is.
 */
export function insertDefinitionFor(d: ToolEntry['definition'], offersBulkPlan: boolean): ToolEntry['definition'] {
  if (d !== dataStoreInsertTool.definition && d !== dataStoreInsertBulkTool.definition) return d;
  return offersBulkPlan ? dataStoreInsertBulkTool.definition : dataStoreInsertTool.definition;
}

// === data_store_query ===

interface QueryInput {
  collection: string;
  filter?: Record<string, unknown> | undefined;
  sort?: Array<{ field: string; order: 'asc' | 'desc' }> | undefined;
  limit?: number | undefined;
  offset?: number | undefined;
  aggregate?: {
    group_by?: string[] | undefined;
    metrics: Array<{ field: string; fn: string; alias?: string | undefined }>;
  } | undefined;
}

export const dataStoreQueryTool: ToolEntry<QueryInput> = {
  definition: {
    name: 'data_store_query',
    description: 'Search and analyze data in your tables — filter rows, sort results, count items, calculate sums and averages.',
    eager_input_streaming: true,
    input_schema: {
      type: 'object' as const,
      properties: {
        collection: { type: 'string', description: 'Table name' },
        filter: {
          type: 'object',
          description: 'Filter conditions as JSON. Examples: { status: "active" }, { revenue: { "$gt": 1000 } }, { "$or": [{ a: 1 }, { b: 2 }] }. Filter a subject column by the linked name, e.g. { client: "Acme GmbH" }.',
        },
        sort: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              field: { type: 'string' },
              order: { type: 'string', enum: ['asc', 'desc'] },
            },
            required: ['field', 'order'],
          },
          description: 'Sort order',
        },
        limit: { type: 'number', description: 'Max rows to return (default: 50, max: 500)' },
        offset: { type: 'number', description: 'Skip N rows (for pagination)' },
        aggregate: {
          type: 'object',
          properties: {
            group_by: {
              type: 'array',
              items: { type: 'string' },
              description: 'Columns to group by',
            },
            metrics: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  field: { type: 'string', description: 'Column to aggregate (use "*" for count)' },
                  fn: { type: 'string', enum: ['sum', 'avg', 'min', 'max', 'count', 'count_distinct'] },
                  alias: { type: 'string', description: 'Output column name' },
                },
                required: ['field', 'fn'],
              },
            },
          },
          required: ['metrics'],
          description: 'Aggregation: group_by + metrics',
        },
      },
      required: ['collection'],
    },
  },
  handler: async (input: QueryInput, agent): Promise<string> => {
    const storeRef = agent.toolContext.dataStore;
    if (!storeRef) return 'DataStore not available.';

    try {
      const sort: DataStoreSort[] | undefined = input.sort;
      const aggregate = input.aggregate
        ? {
            groupBy: input.aggregate.group_by,
            metrics: input.aggregate.metrics.map(m => ({
              field: m.field,
              fn: m.fn as DataStoreMetric['fn'],
              alias: m.alias,
            })),
          }
        : undefined;

      const { rows, total } = storeRef.queryRecords({
        collection: input.collection,
        filter: input.filter,
        sort,
        limit: input.limit,
        offset: input.offset,
        aggregate,
        subjectsByName: true,
        reader: stampWriterOf(agent),
      });

      if (rows.length === 0) {
        return `No results found in "${input.collection}"${input.filter ? ' matching filter' : ''}.`;
      }

      // Format as markdown table
      const allKeys = Object.keys(rows[0]!).filter(k => k !== '_id');
      const header = `| ${allKeys.join(' | ')} |`;
      const separator = `| ${allKeys.map(() => '---').join(' | ')} |`;
      const body = rows.map(row => {
        const cells = allKeys.map(k => {
          const v = row[k];
          if (v === null || v === undefined) return '';
          return String(v);
        });
        return `| ${cells.join(' | ')} |`;
      });

      const table = [header, separator, ...body].join('\n');
      const meta = `Showing ${rows.length} of ${total} result(s).`;

      // Append raw JSON for precision
      const rawJson = JSON.stringify(rows);
      // JSON.stringify escapes `"` but NOT `<` — a row value containing
      // `</raw_json>` closed this block before renderFence neutralised it.
      return compose([
        engineText(meta), engineText(table), renderFence('raw_json', rawJson),
      ], '\n\n');
    } catch (err) {
      if (err instanceof StampedReadRefused) return err.message;
      return `Error working with data table: ${getErrorMessage(err)}`;
    }
  },
};

// === data_store_list ===

interface ListInput {
  scope?: string | undefined;
  include_schema?: boolean | undefined;
}

export const dataStoreListTool: ToolEntry<ListInput> = {
  definition: {
    name: 'data_store_list',
    description: 'Browse your data tables and see what columns each one has.',
    eager_input_streaming: true,
    input_schema: {
      type: 'object' as const,
      properties: {
        scope: { type: 'string', description: 'Filter by scope "type:id"' },
        include_schema: { type: 'boolean', description: 'Include full column definitions (default: false)' },
      },
      required: [],
    },
  },
  handler: async (input: ListInput, agent): Promise<string> => {
    const storeRef = agent.toolContext.dataStore;
    if (!storeRef) return 'DataStore not available.';

    try {
      let collections = storeRef.listCollections(stampWriterOf(agent));

      if (input.scope) {
        const scopeRef = parseScopeString(input.scope);
        if (scopeRef) {
          collections = collections.filter(c =>
            c.scopeType === scopeRef.type && (scopeRef.id === '' || c.scopeId === scopeRef.id)
          );
        }
      }

      if (collections.length === 0) {
        return 'No data tables found.';
      }

      const lines = collections.map(c => {
        const scope = `${c.scopeType}${c.scopeId ? ':' + c.scopeId : ''}`;
        const cols = c.columns.map(col => `${col.name}:${col.type}`).join(', ');
        const uk = c.uniqueKey ? ` | UK: [${c.uniqueKey.join(', ')}]` : '';
        const base = `**${c.name}** — ${c.recordCount} records (${scope})${uk}`;

        if (input.include_schema) {
          const schema = c.columns.map(col =>
            `  - ${col.name}: ${col.type}${col.unique ? ' (unique)' : ''}`
          ).join('\n');
          return `${base}\n  Updated: ${c.updatedAt.slice(0, 10)}\n${schema}`;
        }
        return `${base} — [${cols}]`;
      });

      return lines.join('\n\n');
    } catch (err) {
      return `Error working with data table: ${getErrorMessage(err)}`;
    }
  },
};

// === data_store_delete ===

interface DeleteInput {
  collection: string;
  filter: Record<string, unknown>;
}

export const dataStoreDeleteTool: ToolEntry<DeleteInput> = {
  undo: 'restorable',
  destructive: { mode: 'data' },
  definition: {
    name: 'data_store_delete',
    description: 'Remove records from a data table that match a filter. Cannot delete all records without a filter — use this for cleanup of specific entries.',
    eager_input_streaming: true,
    input_schema: {
      type: 'object' as const,
      properties: {
        collection: { type: 'string', description: 'Table name' },
        filter: {
          type: 'object',
          description: 'Filter to match records for deletion. Same syntax as data_store_query filter. E.g. {"status": "cancelled"} or {"_id": {"$in": [1, 2, 3]}}',
        },
      },
      required: ['collection', 'filter'],
    },
  },
  handler: async (input: DeleteInput, agent): Promise<string> => {
    const storeRef = agent.toolContext.dataStore;
    if (!storeRef) return 'DataStore not available.';

    try {
      return withInstanceWrite(agent, { site: 'data_store_delete#delete', kind: 'delete', store: 'data_store', target: () => [['collection', storeRef.collectionIdOf(input.collection)]], main: ['delete'] }, (w) => {
        const { deleted } = w.run('delete', () => storeRef.deleteRecordsReturningIds({
          collection: input.collection,
          filter: input.filter,
        }, stampWriterOf(agent)), ifRemovedIds, (v) => ({ noun: 'records', ids: v.ids }));

        if (deleted > 0) {
          channels.dataStoreInsert.publish({
            event: 'records_deleted',
            collection: input.collection,
            deletedCount: deleted,
          });
        }

        return deleted > 0
          ? `Deleted ${deleted} record(s) from ${input.collection}.`
          : `No records matched the filter in ${input.collection}.`;
      });
    } catch (err) {
      return `Error working with data table: ${getErrorMessage(err)}`;
    }
  },
};

// === data_store_drop ===

interface DropInput {
  collection: string;
}

export const dataStoreDropTool: ToolEntry<DropInput> = {
  undo: 'restorable',
  destructive: { mode: 'data' },
  definition: {
    name: 'data_store_drop',
    description: 'Permanently remove an entire data table including all records and its schema. Use with caution — this cannot be undone.',
    eager_input_streaming: true,
    input_schema: {
      type: 'object' as const,
      properties: {
        collection: { type: 'string', description: 'Table name to drop' },
      },
      required: ['collection'],
    },
  },
  handler: async (input: DropInput, agent): Promise<string> => {
    const storeRef = agent.toolContext.dataStore;
    if (!storeRef) return 'DataStore not available.';

    try {
      return withInstanceWrite(agent, { site: 'data_store_drop#delete', kind: 'delete', store: 'data_store', target: () => [['collection', storeRef.collectionIdOf(input.collection)]], main: ['drop'] }, (w) => {
        const dropped = w.run('drop', () => storeRef.dropCollection(input.collection, stampWriterOf(agent)), ifTrue);
        if (dropped) {
          channels.dataStoreInsert.publish({
            event: 'collection_dropped',
            collection: input.collection,
          });
          return `Dropped collection "${input.collection}" and all its records.`;
        }
        return `Collection "${input.collection}" not found.`;
      });
    } catch (err) {
      return `Error dropping collection: ${getErrorMessage(err)}`;
    }
  },
};
