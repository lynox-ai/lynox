import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { LynoxHTTPApi } from './http-api.js';
import { reloadConfig } from '../core/config.js';
import type { Engine } from '../core/engine.js';
import type { EmittedStreamEvent } from '../types/tools.js';
import type { BetaUsage } from '@anthropic-ai/sdk/resources/beta/messages/messages.js';
import type { CostSnapshot } from '../types/modes.js';
import { CARRIES, type Carry } from '../../packages/web-ui/src/lib/access-trail-words.js';

/**
 * The owner's view of the actor trail says each read of a person with delegated access by a word,
 * and the word must name every kind of content the route returned (`CARRIES`, held to the words by
 * `access-trail-words-routes.svelte.test.ts`). This file holds the declarations themselves to the
 * routes: it reads the real answer of every worded GET route, as a mandate, on a real engine with
 * seeded data, collects every field name in it, and gives each name a kind. A name it does not know
 * fails, so a new field cannot arrive unplaced; a kind the route's declaration does not hold fails,
 * so a declaration cannot say less than the route gives.
 *
 * What it does not see: a field a route only sends in a state the seed does not reach. The seed
 * aims at the fullest answer each route gives a mandate; a route it cannot fill is listed with
 * its reason (`NOT_MEASURED`), and a route a mandate is refused at is listed apart (`REFUSED`).
 */

/** A field's kind: content the word must name, or `state` (a status, a count, a setting, an id). */
type Kind = Carry;
/** What a field holds: one kind, or several (a stored plan holds its workflow, steps and instructions). */
type Place = Kind | readonly Kind[];

/** The names of a group, one kind each; `FIELD_GROUPS` keeps every name in one group only. */
const FIELD_GROUPS: ReadonlyArray<readonly [Kind, string]> = [
  // Ids, times, counts, flags, statuses, settings, and the containers whose items carry the content.
  ['state', `
    id _id accountId action active activeRun actor added ageMs applied approval_id archetype_id askingSteps assignee
    atomic attachable auth authenticated auto_handled available awaitsStamp backups base_url batch_parent_id blocks
    broker_available bucket bulkId built_in_provider by_kind by_model change changedFields changes channel checksum
    checksumBinding chatThreadId classifiedAt classifierVersion client_key client_source collections columns
    communityCount compared completed_at composition_json computedAt confidence configured confirmedAt confirmed_at
    conflict conflicts connectedBy connection_created_at connection_id consentFields contained context_id
    contract_grant_id contract_state count counts create createdAt _created_at created_at created_by daily databases
    dataStoreRows date day decidedAt degraded delete deselected draft_ready duration_ms durableMemory effect enabled end
    end_iso entityCount entityType entries error error_text executable executedAt expiresAt expiresInMs fail_count
    failed failedCount failedOnce failureLimit firstSeenAt firstSessionAt foundAsPlanned grantEnabled grant_id haltKey
    haltReason hard_limits hasChanges hasConfig heads held hiddenAddsTargets hiddenUncheckedTargets hostRewrote
    importance importWaiting inboxPushEnabled indicator inEffect invalid invalidReasons is_archived isDirectory
    is_error is_favorite is_unread item itemCount itemId items judge judgeModel judgeOwnKey judgeRule judgeRuleHash
    judgeSample judgeSeen judgeServedBy judgesHtml key kind knowledgeDone knowledgeThreadId label lastActivity
    lastPersistedSeq lastRunAt lastSeenAt lift_entry lift_grant_id limit list listFilters listFirstPage listForm
    listNote listStartChecksum managed managed_broker massSend matcherKind maxTargets max_per_spawn_cents max_retries
    memoryCount memoryFiles mentionCount message_count messageId metricName metrics mode model_id model_tier
    model_tier_source multiSelect notifyOnUnsnooze occurredAt open openai_model_id origin outcome owner_switches_on
    parameters parent_run_id parent_task_id partial passUnclear path paused pending pendingCount perHour per_spawn_cents
    perMinute period phase pinned pipeline_run_id primary_subject_id priority probeBlock probeConfirmed probeOwn
    profiles progress promptId promptType prompt_hash provider providers public_demo publicKey purged pushNudge
    quietHours reader_may_connect reason recent recipientDiffers recipients_unconfirmed recordCount relationCount
    relationType removed replyToElsewhere requires_user resumeOpen resumesAt resumeSends resumeTries retentionBlocked
    retentionDays retry_count reviewAction reviewedAt role ruleFromArtifact rulesPending rulesPendingByAccount
    ruleWithheld runCount run_count runId run_id running runs run_tier run_type sampleCount schedulable schedule_cron
    scopeId scope_id scopeType scope_type search search_restart_pending searxng searxng_from_env searxng_problem
    searxng_url secretKeyType secretName secrets sentUnknown seq sequence_order session_id sessionId settled setup
    shopAddedMarkup size skip_extraction skipped snoozed source sourceChannel sourceMemoryId sourceRunId
    sourceThreadDeletedAt sourceThreadId sourceType sourceUntrusted spawn_depth spawn_max_agents_per_call
    spawn_max_depth spawn_max_turns spawn_parent_id start startDomains startedAt started_at start_iso stats status
    step_count stoppable stop_reason subjectId successCount summary_up_to superseded supersededBy supported takenBack
    takenOver targetOrigin targets targetsEnabled targetSystem task_hash tenantId tenant_id thread threadId threadInsights
    threadKey threadRows threads tier timeline timeoutMs tombstoned tool_call_count toolCalls toolCounts
    tool_http_per_day tool_http_per_hour tool_name tool_use_id total total_duration_ms totalDurationMs total_runs
    triggerId trigger_origin triggers truncated type tz unchanged unclear unclearStays undo undoable undoableParts undone
    undoneBy undoOpen undoUntil uniqueKey unit_label unread unsnoozeOnReply unsourced update updatedAt _updated_at
    updated_at user_turn_runs user_turns user_wait_ms version viewer viewer_tag window wooProductsOnly
    workflow_awaits_stamp workflow_id writeForm writeFormConfirmation writeFormNote writeMethod written
    api_key api_base_url bugsink google api_cost_source avg_duration_ms default_context_window_tokens
    afterUntrusted afterUntrustedBy mailDate accounts performedAt next_run_at last_run_at last_run_status lastInteractionAt
  `],
  // What it cost: money, tokens, budgets.
  ['cost', `
    cost_usd costUsd total_cost_usd totalCostUsd avg_cost_usd api_cost_usd cost_cents used_cents budget_cents
    topup_cents available_cents limit_cents projection costCapUsd cost_by_model tokens_in tokens_out tokens_cache_read
    tokens_cache_write total_tokens total_tokens_in total_tokens_out unit_count units
  `],
  ['task', 'task_text task'],
  ['answer', 'response_text question options'],
  ['io', 'input_json output_json filing'],
  ['result', 'result last_run_result'],
  ['mail', 'snippet fromAddress fromName bodyText to cc bcc from reasonDe md body mail payloadJson'],
  ['values', 'before after judgeOutliers probe'],
  ['memory', 'playbook subjectHint subjectName subjectTarget memories'],
  ['contact', 'email phone company notes language channel_id contact'],
  ['deals', 'deals stage currency next_action pipeline total_value'],
  ['graph', 'aliases nodes edges entities entity relations fromEntityId toEntityId'],
  ['names', 'dupName subjects merges'],
  ['rules', 'rules matcherValue'],
  ['interaction', 'interactions lastInteractionSummary'],
  ['other_mails', 'recentThreads openFollowups outboundHistory reminders sender'],
  ['workflow', 'manifest_name workflows'],
  ['steps', 'steps step_id'],
  ['tasks', 'tasks'],
  ['file', 'file'],
];

/**
 * Field names with one meaning wherever they stand. A name that means different things on
 * different routes (`description`, `name`, `text`, `title`, …) is not here but in `ROUTE_FIELDS`,
 * so each route that sends it must place it.
 */
const FIELDS: Readonly<Record<string, Place>> = Object.fromEntries(
  FIELD_GROUPS.flatMap(([kind, names]) => names.trim().split(/\s+/).map((n) => [n, kind] as const)),
);

const mailOf = (kind: Kind): Record<string, Kind> => ({ subject: kind, address: kind, name: kind });
/** Field names placed per route, for names whose kind depends on the route. */
const ROUTE_FIELDS: Readonly<Record<string, Readonly<Record<string, Place>>>> = {
  'GET /api/threads': { title: 'title', summary: 'summary' },
  'GET /api/threads/:id': { title: 'title', summary: 'summary' },
  'GET /api/thread-insights': { title: 'title' },
  'GET /api/subjects/:id/footprint': { title: 'title', summary: 'summary', subject: 'state', name: 'state', records: 'rows' },
  'GET /api/threads/:id/messages': { content: 'messages', text: 'messages', messages: 'state', allowedTargets: 'messages' },
  'GET /api/inbox/items/:id/thread': { messages: 'interaction' },
  'GET /api/inbox/contacts/:email': { name: 'contact' },
  'GET /api/tasks': { title: 'tasks', description: 'tasks', tags: 'tasks', due_date: 'tasks' },
  'GET /api/triggers': { title: 'task', description: 'task' },
  'GET /api/artifacts': { title: 'artifact', description: 'artifact', artifacts: 'state' },
  'GET /api/artifacts/:id': { title: 'artifact', description: 'artifact', content: 'artifact' },
  'GET /api/crm/deals': { title: 'deals', contact_name: 'deals', due_date: 'deals', value: 'deals' },
  'GET /api/crm/contacts/:name/deals': { title: 'deals', contact_name: 'deals', due_date: 'deals', value: 'deals' },
  'GET /api/crm/contacts': { name: 'contact', tags: 'contact', contacts: 'state' },
  'GET /api/crm/contacts/:name/interactions': { contact_name: 'contact', summary: 'interaction' },
  'GET /api/crm/stats': { contacts: 'state' },
  'GET /api/api-profiles': { name: 'state', description: 'state' },
  'GET /api/api-profiles/:id': { name: 'state', description: 'state', profile: 'state' },
  'GET /api/kg/entities': { canonicalName: 'graph', description: 'graph' },
  'GET /api/kg/entities/:id': { canonicalName: 'graph', description: 'graph' },
  'GET /api/kg/graph': { canonicalName: 'graph', description: 'graph' },
  'GET /api/merges': { canonicalName: 'names' },
  'GET /api/workflows/library': { name: 'workflow', description: 'workflow' },
  'GET /api/workflows/:id': { manifest_json: ['workflow', 'steps', 'task'] },
  // `setup.name`: who set the entry up, the reader's own display name.
  'GET /api/approvals': { ...mailOf('mail'), name: 'state' },
  'GET /api/inbox/items': mailOf('mail'),
  'GET /api/inbox/items/:id': mailOf('mail'),
  'GET /api/inbox/items/:id/full': mailOf('mail'),
  // The sender's other mails: each of their fields is one of those mails, not the mail asked for.
  'GET /api/inbox/items/:id/context': {
    ...mailOf('other_mails'), snippet: 'other_mails', fromAddress: 'other_mails', fromName: 'other_mails', reasonDe: 'other_mails',
  },
  'GET /api/files': { name: 'file' },
  'GET /api/datastore/collections': { name: 'state' },
  'GET /api/datastore/:collection': { rows: 'rows' },
  'GET /api/subjects': { name: 'names' },
  'GET /api/memory/:ns': { content: 'memory' },
  'GET /api/files/read': { content: 'content' },
  'GET /api/knowledge/entries': { text: 'memory' },
  'GET /api/knowledge/queue': { text: 'memory' },
  'GET /api/knowledge/blocks': { profile: 'memory' },
  'GET /api/inbox/rules': { name: 'rules' },
  'GET /api/metrics': { value: 'state' },
  'GET /api/bulk/runs/:id/targets': { diff: 'values' },
  'GET /api/sessions/:id/changeset': { diff: 'changes', files: 'state' },
  'GET /api/migration/preview': { artifacts: 'state' },
  'GET /api/providers/status': { description: 'state' },
  'GET /api/provider/status': { description: 'state' },
};

/**
 * Containers whose keys are data, not names a route chose (a table's columns, a map keyed by tool
 * or account, a record's values before and after): the container has a kind, and nothing inside
 * it is read as a field name.
 */
const OPAQUE: ReadonlySet<string> = new Set(['rows', 'toolCounts', 'rulesPendingByAccount', 'invalidReasons', 'before', 'after', 'listFilters']);

/**
 * Routes whose answer is taken whole as one kind, each with why. Kept small and named: a field
 * these routes add is not looked at.
 */
const WHOLE: Readonly<Record<string, { readonly kind: Kind; readonly why: string }>> = {
  'GET /api/config': { kind: 'state', why: 'the instance settings and what the build supports: switches, limits, the model in use' },
  'GET /api/llm/catalog': { kind: 'state', why: 'the catalogue of providers and models the build ships, with their prices' },
  'GET /api/mail/presets': { kind: 'state', why: 'the mail providers the build knows, with their server addresses' },
  'GET /api/voice/info': { kind: 'state', why: 'which speech services are available and set, with the voices the build ships' },
  'GET /api/tools/available': { kind: 'state', why: 'the names and descriptions of the tools the build ships' },
  'GET /api/threads/:id/debug-export': { kind: 'export', why: 'the whole chat for a bug report by definition: messages, runs, costs and memory, said by the word as an export' },
};

/**
 * What each event of a run's live stream carries, by its type. Typed against the engine's event
 * union: a new event type does not compile until it is placed here and sampled in `STREAM_SAMPLE`.
 */
const STREAM_EVENTS: Readonly<Record<EmittedStreamEvent['type'], Kind>> = {
  text: 'answer',
  thinking: 'thinking',
  thinking_done: 'state',
  tool_call: 'io',
  tool_progress: 'state',
  api_cost: 'cost',
  tool_result: 'io',
  spawn: 'cost',
  spawn_progress: 'state',
  spawn_child_done: 'cost',
  turn_end: 'cost',
  error: 'state',
  warning: 'state',
  retry: 'state',
  cost_warning: 'cost',
  continuation: 'state',
  pipeline_start: 'steps',
  pipeline_progress: 'result',
  context_pressure: 'state',
  context_budget: 'state',
  changeset_ready: 'state',
  context_compacted: 'summary',
  compaction_offer: 'state',
  knowledge_write: 'memory',
  bulk_run_planned: 'state',
  allowed_target: 'answer',
};
/** Kinds an event carries beside its main one: a workflow's start names the workflow and each step's instruction. */
const STREAM_EVENTS_ALSO: Readonly<Partial<Record<EmittedStreamEvent['type'], readonly Kind[]>>> = {
  pipeline_start: ['workflow', 'task'],
};

/** One event of every type, as a run's buffer holds them; the stream route replays them all. */
const STREAM_SAMPLE: { readonly [K in EmittedStreamEvent['type']]: Extract<EmittedStreamEvent, { type: K }> } = {
  text: { type: 'text', text: 'Hier der Entwurf', agent: 'lynox' },
  thinking: { type: 'thinking', thinking: 'Der Kunde will den Preis', agent: 'lynox' },
  thinking_done: { type: 'thinking_done', agent: 'lynox' },
  tool_call: { type: 'tool_call', name: 'read_file', input: { path: 'offerte.txt' }, agent: 'lynox' },
  tool_progress: { type: 'tool_progress', tool: 'read_file', phase: 'reading', agent: 'lynox' },
  api_cost: { type: 'api_cost', tool: 'http_request', profileId: 'p1', profileName: 'Wetter', endpoint: '/v1', costUsd: 0.001, source: 'profile', agent: 'lynox' },
  tool_result: { type: 'tool_result', name: 'read_file', result: 'Preis 100', agent: 'lynox' },
  spawn: { type: 'spawn', spawnId: 's1', subAgents: [{ id: 'a1', name: 'Recherche' }], estimatedCostUSD: 0.01, agent: 'lynox' },
  spawn_progress: { type: 'spawn_progress', spawnId: 's1', elapsedS: 1, running: ['a1'], lastToolBySub: { a1: 'web_research' }, agent: 'lynox' },
  spawn_child_done: { type: 'spawn_child_done', spawnId: 's1', subAgent: 'Recherche', subAgentId: 'a1', ok: true, elapsedS: 2, costUsd: 0.01, agent: 'lynox' },
  turn_end: { type: 'turn_end', stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 5 } as unknown as BetaUsage, agent: 'lynox' },
  error: { type: 'error', message: 'Zeitüberschreitung', fatal: false, agent: 'lynox' },
  warning: { type: 'warning', code: 'slow', agent: 'lynox' },
  retry: { type: 'retry', attempt: 1, maxAttempts: 3, delayMs: 10, reason: 'overloaded', agent: 'lynox' },
  cost_warning: { type: 'cost_warning', snapshot: { inputTokens: 10, outputTokens: 5, estimatedCostUSD: 0.01, iterationsUsed: 1, budgetPercent: 50 } as unknown as CostSnapshot, agent: 'lynox' },
  continuation: { type: 'continuation', iteration: 1, max: 3, agent: 'lynox' },
  pipeline_start: { type: 'pipeline_start', pipelineId: 'p1', name: 'Wochenbericht', steps: [{ id: 's1', task: 'Zahlen holen' }], agent: 'lynox' },
  pipeline_progress: { type: 'pipeline_progress', stepId: 's1', status: 'completed', summary: 'Zahlen geholt', agent: 'lynox' },
  context_pressure: { type: 'context_pressure', droppedMessages: 1, usagePercent: 80, agent: 'lynox' },
  context_budget: { type: 'context_budget', totalTokens: 10, maxTokens: 100, usagePercent: 10, agent: 'lynox' },
  changeset_ready: { type: 'changeset_ready', fileCount: 1, agent: 'lynox' },
  context_compacted: { type: 'context_compacted', summary: 'Bisher: Offerte für Brunner', previousUsagePercent: 90, agent: 'lynox' },
  compaction_offer: { type: 'compaction_offer', usagePercent: 90, agent: 'lynox' },
  knowledge_write: { type: 'knowledge_write', id: 'k1', status: 'active', text: 'Brunner zahlt spät', agent: 'lynox' },
  bulk_run_planned: { type: 'bulk_run_planned', runId: 'b1' },
  allowed_target: { type: 'allowed_target', address: 'https://example.invalid/offerte', source: 'read' },
};

/**
 * Worded routes this file does not measure, each with why. A route a mandate is refused at is in
 * `REFUSED` instead, and its refusal is asserted.
 */
const NOT_MEASURED: Readonly<Record<string, string>> = {
  'GET /api/bulk/runs/:id/spread-hosts': 'pages the hosts of a judged run awaiting approval, which only a judge model\'s verdicts on its targets give it',
  'GET /api/oauth/connect/:id': 'answers with a redirect to the provider\'s sign-in page, or with a page saying why not; it sends nothing of the instance back',
};

/** Worded routes a mandate is refused at (403): the trail writes a refused row, never an answer. */
const REFUSED: readonly string[] = [
  'GET /api/access-trail',
  'GET /api/secrets',
  'GET /api/workflows/:id/stamp-preview',
  'GET /api/workflows/:id/takeover-preview',
  'GET /api/tasks/:id/stamp-preview',
  'GET /api/triggers/:id/takeover-preview',
  'GET /api/triggers/:id/confirm-recipients-preview',
  'GET /api/api-profiles/:id/client',
  'GET /api/connections/records',
  'GET /api/connections/erasures/:id',
  'GET /api/google/oauth-url',
];

/** A field as the walk found it: its path (`runs.task_text`) and its own name (`task_text`). */
interface Found { readonly path: string; readonly name: string }

/** Every field name in a JSON answer, with its path; an array's items share their parent's path. */
function walk(value: unknown, prefix: string, out: Found[]): void {
  if (Array.isArray(value)) { for (const v of value) walk(v, prefix, out); return; }
  if (value === null || typeof value !== 'object') return;
  for (const [name, v] of Object.entries(value)) {
    const path = prefix === '' ? name : `${prefix}.${name}`;
    out.push({ path, name });
    if (!OPAQUE.has(name)) walk(v, path, out);
  }
}

/** What an answer was measured to carry, and the field names nothing placed. */
interface Measured { readonly kinds: ReadonlyMap<Kind, string>; readonly unknown: readonly string[] }

/** The kinds a route's answer carries: a JSON body by its fields, a stream by its events, any other body as a file. */
function measure(action: string, contentType: string, body: string): Measured {
  const kinds = new Map<Kind, string>();
  const unknown: string[] = [];
  const add = (k: Kind, why: string): void => { if (!kinds.has(k)) kinds.set(k, why); };
  if (contentType.startsWith('text/event-stream')) {
    for (const m of body.matchAll(/^event: (.+)$/gm)) {
      const type = m[1]!;
      // The route's own frames: the end of the tail and the keep-alive, no content.
      if (type === 'done' || type === 'heartbeat') continue;
      const kind = (STREAM_EVENTS as Readonly<Record<string, Kind>>)[type];
      if (kind === undefined) { unknown.push(`event:${type}`); continue; }
      add(kind, `event:${type}`);
      for (const also of (STREAM_EVENTS_ALSO as Readonly<Record<string, readonly Kind[]>>)[type] ?? []) add(also, `event:${type}`);
    }
    return { kinds, unknown };
  }
  if (!contentType.startsWith('application/json')) { add('file', '(body)'); return { kinds, unknown }; }
  const found: Found[] = [];
  walk(JSON.parse(body) as unknown, '', found);
  const whole = WHOLE[action];
  if (whole !== undefined) { if (found.length > 0) add(whole.kind, '(whole)'); return { kinds, unknown }; }
  const own = ROUTE_FIELDS[action] ?? {};
  for (const f of found) {
    const place = own[f.name] ?? FIELDS[f.name];
    if (place === undefined) unknown.push(f.path);
    else for (const k of typeof place === 'string' ? [place] : place) add(k, f.path);
  }
  return { kinds, unknown: [...new Set(unknown)] };
}

/** The content kinds measured that the declaration does not hold, as `kind (field)`. */
function undeclared(declared: readonly Carry[], m: Measured): string[] {
  return [...m.kinds].filter(([k]) => k !== 'state' && !declared.includes(k)).map(([k, why]) => `${k} (${why})`);
}

describe('what a mandate\'s worded reads return, held to their declarations (real engine)', () => {
  // Built at RUNTIME: a key-shaped literal in a fixture is what the commit-time secret
  // scan looks for, and this repo is public.
  const SECRET = `t-${randomBytes(12).toString('hex')}`;
  let api: LynoxHTTPApi;
  let dir: string;
  let outside: string;
  let base: string;
  let mandateCookie: string;
  const saved: Record<string, string | undefined> = {};
  const ENV = ['LYNOX_DATA_DIR', 'LYNOX_HTTP_SECRET', 'LYNOX_ALLOW_PLAIN_HTTP', 'LYNOX_VAULT_KEY', 'LYNOX_BILLING_TIER', 'LYNOX_MANAGED_MODE',
    'LYNOX_DURABLE_MEMORY_ENABLED', 'LYNOX_FEATURE_UNIFIED_INBOX', 'LYNOX_FEATURE_APPROVAL_QUEUE'];
  type Inner = {
    engine: Engine;
    rateCounts: Map<string, unknown>;
    server: Server | null;
    sessionStore: { sessions: Map<string, unknown> };
  };
  const inner = (): Inner => api as unknown as Inner;
  /** The concrete path each measured route is asked at, filled in by the seed. */
  const paths: Record<string, string> = {};

  const THREAD = 't-carries';
  const MANDATE_EMAIL = 'ida@example.invalid';
  const MANDATE_ID = 'TEST-MANDATE-CARRIES';
  const stamp = { grants: null, runId: null, writtenBy: null, untrusted: false } as const;
  const need = <T>(v: T | null | undefined, what: string): T => {
    if (v === null || v === undefined) throw new Error(`fixture: no ${what}`);
    return v;
  };

  /** Fills every store a worded route reads, so each answer holds the fields it can carry. */
  async function seed(): Promise<void> {
    const e = inner().engine;
    const threads = need(e.getThreadStore(), 'thread store');
    threads.createThread(THREAD, { title: 'Offerte Brunner' });
    threads.appendMessages(THREAD, [
      { role: 'user', content: 'Bitte eine Offerte für Brunner' },
      { role: 'assistant', content: [{ type: 'text', text: 'Hier der Entwurf' }] },
    ], 0, { message_count: 2, total_cost_usd: 0.01 });

    const history = need(e.getRunHistory(), 'run history');
    const run = history.insertRun({ sessionId: THREAD, taskText: 'Offerte vorbereiten', modelTier: 'sonnet', modelId: 'test-model' });
    history.updateRun(run, { responseText: 'Entwurf mit Preisen', costUsd: 0.01, status: 'completed' });
    history.insertToolCall({ runId: run, toolName: 'read_file', inputJson: '{"path":"offerte.txt"}', outputJson: '"Preis 100"', durationMs: 1, sequenceOrder: 0 });
    history.upsertMetric({ metricName: 'antwortzeit', value: 3 });
    // A workflow run started from the chat, with one step that ran and its result.
    history.insertPipelineRun({
      id: 'p-carries', manifestName: 'Wochenbericht', status: 'completed', originThreadId: THREAD, totalCostUsd: 0.02, stepCount: 1,
      manifestJson: JSON.stringify({ name: 'Wochenbericht', steps: [{ id: 's1', task: 'Zahlen holen' }] }),
    });
    history.insertPipelineStepResult({ pipelineRunId: 'p-carries', stepId: 's1', status: 'completed', result: 'Zahlen geholt', costUsd: 0.02, modelTier: 'sonnet' });
    history.insertPlannedPipeline({
      id: 'w-carries', name: 'Wochenbericht', goal: 'Bericht', steps: [{ id: 's1', task: 'Zahlen holen' }],
      reasoning: 'Jede Woche', estimatedCost: 0.1, createdAt: new Date().toISOString(), template: true,
    }, null);
    paths['GET /api/history/runs/:id'] = `/api/history/runs/${run}`;
    paths['GET /api/history/runs/:id/tool-calls'] = `/api/history/runs/${run}/tool-calls`;
    paths['GET /api/workflows/:id'] = '/api/workflows/p-carries';
    paths['GET /api/workflows/:id/steps'] = '/api/workflows/p-carries/steps';

    const knowledge = need(e.getKnowledgeStore(), 'knowledge store');
    knowledge.write({ text: 'Brunner zahlt spät', subjectName: 'Brunner AG', sourceChannel: 'agent', sourceUntrusted: false });
    knowledge.write({ text: 'Brunner will Rabatt', sourceChannel: 'agent', sourceUntrusted: true, sourceThreadId: THREAD });
    await need(e.getMemory(), 'memory').save('knowledge', 'Brunner AG, Zürich');

    const crm = need(e.getCRM(), 'crm');
    crm.upsertContact({ name: 'Anna Brunner', email: 'anna@example.invalid', company: 'Brunner AG', notes: 'Rückruf', tags: ['vip'] }, stamp);
    crm.logInteraction({ contact_name: 'Anna Brunner', type: 'email', channel: 'email', summary: 'Anfrage zur Offerte' }, stamp);
    crm.upsertDeal({ title: 'Offerte Brunner', contact_name: 'Anna Brunner', value: 100, stage: 'proposal', next_action: 'Anrufen' }, stamp);

    const data = need(e.getDataStore(), 'data store');
    data.createCollection({ name: 'kunden', scope: { type: 'global', id: 'global' }, columns: [{ name: 'firma', type: 'string' }] });
    data.insertRecords({ collection: 'kunden', records: [{ firma: 'Brunner AG' }], stamp });

    const artifact = need(e.getArtifactStore(), 'artifact store').save({ title: 'Angebot', content: '<p>Preis 100</p>', threadId: THREAD });
    paths['GET /api/artifacts/:id'] = `/api/artifacts/${artifact.id}`;

    const tasks = need(e.getTaskManager(), 'task manager');
    tasks.create({ title: 'Brunner anrufen', description: 'Wegen der Offerte' });
    const plan = tasks.create({ title: 'Wochenbericht', description: 'Bericht an Brunner senden', scheduleCron: '0 8 * * 1', taskType: 'scheduled', confirmedAt: new Date().toISOString() });
    tasks.recordTaskRun(plan.id, 'Bericht gesendet', 'success');
    need(e.getPromptStore(), 'prompt store').insertAskUser(THREAD, 'Welcher Preis gilt?', ['100', '120']);

    // A merge of two entries, and the kept one anchored to the chat, so its footprint has a chat.
    const subjects = need(e.getSubjectStore(), 'subject store');
    const dup = subjects.createSubject({ kind: 'organization', name: 'Acme GmbH' });
    const kept = subjects.createSubject({ kind: 'organization', name: 'Acme' });
    const { runMerge } = await import('../core/subject-merge-runner.js');
    if (!runMerge(subjects, null, threads, dir, dup, kept).ok) throw new Error('fixture: merge');
    threads.updateThread(THREAD, { primary_subject_id: kept });
    paths['GET /api/subjects/:id/footprint'] = `/api/subjects/${kept}/footprint`;
    paths['GET /api/kg/entities/:id'] = `/api/kg/entities/${kept}`;

    const { getFileAreaDir } = await import('../core/workspace.js');
    mkdirSync(getFileAreaDir(), { recursive: true });
    writeFileSync(join(getFileAreaDir(), 'plan.txt'), 'Preis 100');
    paths['GET /api/files/read'] = '/api/files/read?path=plan.txt';
    paths['GET /api/files/download'] = '/api/files/download?path=plan.txt';

    const inbox = need(e.getInboxRuntime(), 'inbox runtime');
    const item = inbox.state.insertItemWithAudit({
      accountId: 'acc-1', channel: 'email', threadKey: 'th-1', bucket: 'requires_user', confidence: 0.9, reasonDe: 'Frage zur Offerte',
      classifiedAt: new Date(), classifierVersion: 'v1', fromAddress: 'anna@example.invalid', fromName: 'Anna Brunner',
      subject: 'Offerte', mailDate: new Date(), snippet: 'Guten Tag', messageId: '<m1@example.invalid>',
    }, { action: 'classified', actor: 'classifier', payloadJson: '{"bucket":"requires_user"}' }).id;
    inbox.state.insertItem({
      accountId: 'acc-1', channel: 'email', threadKey: 'th-2', bucket: 'draft_ready', confidence: 0.8, reasonDe: 'Antwort möglich',
      classifiedAt: new Date(), classifierVersion: 'v1', fromAddress: 'anna@example.invalid', subject: 'Nachtrag', mailDate: new Date(),
      snippet: 'Noch etwas', messageId: '<m2@example.invalid>',
    });
    inbox.state.insertRule({ accountId: 'acc-1', matcherKind: 'from', matcherValue: 'anna@example.invalid', bucket: 'requires_user', action: 'show', source: 'on_demand', name: 'Anna' });
    inbox.state.insertBulkActionLog({ bulkId: 'bulk-1', itemId: item, priorUserAction: null, priorUserActionAt: null, action: 'archived' });
    inbox.coldStartTracker.start('acc-1');
    // The contact lookup the inbox builds when the contacts are up at its start; here they came up after it.
    const { InboxContactResolver } = await import('../integrations/inbox/contact-resolver.js');
    (inbox as { contactResolver: unknown }).contactResolver = new InboxContactResolver(crm);
    for (const sub of ['', '/audit', '/full', '/thread', '/context']) paths[`GET /api/inbox/items/:id${sub}`] = `/api/inbox/items/${item}${sub}`;
    paths['GET /api/inbox/rules'] = '/api/inbox/rules?accountId=acc-1';

    // A mail waiting for approval, filed under this mandate's grant: a mandate reads its own grant's only.
    const filed = need(e.getApprovalStore(), 'approval store').file({
      filing: { kind: 'mail_send', payload: { accountId: 'acc-1', fromAddress: 'owner@example.invalid', to: [{ address: 'anna@example.invalid' }], cc: [], bcc: [], subject: 'Offerte', bodyText: 'Preis 100', trackFollowup: null } },
      origin: { source: 'workflow', triggerId: 'trg-1', runId: 'run-1', rootRunId: 'run-1' },
      createdBy: `mandate:${MANDATE_EMAIL}`, mandateId: MANDATE_ID,
    });
    if (!filed.ok) throw new Error('fixture: approval');

    const { mintBulkContract } = await import('../core/bulk-external.js');
    const { OWNER_PRINCIPAL } = await import('../core/request-principal.js');
    const target = 'https://shop.example.invalid/wp-json/wc/v3/products/1';
    const planned = need(e.getBulkLedger(), 'bulk ledger').recordExternalPlan({
      createdBy: 't', principal: OWNER_PRINCIPAL, host: 'shop.example.invalid',
      targets: [{ key: target, after: { name: 'Neuer Name' } }], contract: mintBulkContract('shop.example.invalid', [target], 'PUT'),
    });
    if (!planned.ok) throw new Error('fixture: bulk run');
    paths['GET /api/bulk/runs/:id'] = `/api/bulk/runs/${planned.status.id}`;
    paths['GET /api/bulk/runs/:id/targets'] = `/api/bulk/runs/${planned.status.id}/targets`;

    need(e.getApiStore(), 'api store').register({ id: 'wetter', name: 'Wetter', base_url: 'https://api.example.invalid/v1', description: 'Wetterdaten', auth: { type: 'bearer' } }, 'load');
    paths['GET /api/api-profiles/:id'] = '/api/api-profiles/wetter';

    // A live run of the chat whose buffer holds one event of every type, ended so the tail closes.
    need(e.getRunRegistry(), 'run registry').start(THREAD, 'run-carries');
    const buffer = need(e.getRunBufferManager(), 'run buffers').create('run-carries');
    for (const event of Object.values(STREAM_SAMPLE)) buffer.append(event);
    buffer.end();
    paths['GET /api/runs/:runId/stream'] = '/api/runs/run-carries/stream';

    // The chat's file review, made by this mandate's run (only its maker may answer it, and so read it).
    // Tracked only inside the context workspace, where the engine's writes land.
    const { ChangesetManager } = await import('../core/changeset.js');
    const { getWorkspaceDir } = await import('../core/workspace.js');
    const ws = getWorkspaceDir() ?? outside;
    mkdirSync(ws, { recursive: true });
    const file = join(ws, 'angebot.txt');
    writeFileSync(file, 'Preis 100');
    const changes = new ChangesetManager(ws, 'run-carries', [], { createdBy: `mandate:${MANDATE_EMAIL}` });
    changes.backupBeforeWrite(file);
    writeFileSync(file, 'Preis 120');
    changes.recordWritten(file);
    if (!changes.hasChanges()) throw new Error('fixture: changeset');
    inner().sessionStore.sessions.set(THREAD, { getChangesetManager: () => changes });
  }

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-read-carries-'));
    outside = mkdtempSync(join(tmpdir(), 'lynox-read-carries-ws-'));
    for (const k of ENV) saved[k] = process.env[k];
    process.env['LYNOX_DATA_DIR'] = dir;
    process.env['LYNOX_HTTP_SECRET'] = SECRET;
    process.env['LYNOX_ALLOW_PLAIN_HTTP'] = 'true';
    process.env['LYNOX_VAULT_KEY'] = `v-${randomBytes(12).toString('hex')}`;
    process.env['LYNOX_DURABLE_MEMORY_ENABLED'] = 'true';
    // The routes behind a switch answer only with it on: the inbox, the approval queue, bulk runs
    // and the subject graph (the last two through the owner's config).
    process.env['LYNOX_FEATURE_UNIFIED_INBOX'] = '1';
    process.env['LYNOX_FEATURE_APPROVAL_QUEUE'] = '1';
    delete process.env['LYNOX_BILLING_TIER'];
    delete process.env['LYNOX_MANAGED_MODE'];
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ bulk_runs_enabled: true, subject_graph_enabled: true }));
    reloadConfig();
    api = new LynoxHTTPApi();
    await api.init();
    await api.start(0);
    const addr = inner().server?.address();
    if (addr === null || addr === undefined || typeof addr === 'string') throw new Error('fixture: no port');
    base = `http://127.0.0.1:${String(addr.port)}`;
    const { loginSession } = await import('../../packages/web-ui/src/lib/server/auth.js');
    const m = loginSession(SECRET, {
      kind: 'mandate', email: MANDATE_EMAIL, display: 'IDA', mandate_id: MANDATE_ID,
      mandate_expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    })?.token;
    if (m === undefined) throw new Error('fixture: no cookie');
    mandateCookie = m;
    await seed();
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
      if (outside !== undefined) rmSync(outside, { recursive: true, force: true });
      reloadConfig();
    }
  });

  const ask = async (path: string): Promise<Response> => {
    // One ask per route; the per-client window must not answer for the measurement.
    inner().rateCounts.clear();
    return fetch(`${base}${path}`, { headers: { cookie: `lynox_session=${mandateCookie}` } });
  };
  /** The path a route is asked at: its seeded one, or its template with a placeholder id. */
  const pathOf = (action: string): string => paths[action] ?? action.slice('GET '.length).replace(/:[^/]+/g, (p) => ({
    ':id': THREAD, ':ns': 'knowledge', ':name': encodeURIComponent('Anna Brunner'), ':email': encodeURIComponent('anna@example.invalid'), ':collection': 'kunden',
  } as Record<string, string>)[p] ?? 'x1');
  const MEASURED = (): string[] => Object.keys(CARRIES).filter((a) => !REFUSED.includes(a) && NOT_MEASURED[a] === undefined);

  it('places every worded route: measured, refused to a mandate, or listed with its reason', () => {
    const worded = Object.keys(CARRIES);
    expect(worded.length).toBeGreaterThan(90);
    // Each list names worded routes only, and no route is on two.
    for (const a of [...REFUSED, ...Object.keys(NOT_MEASURED)]) expect(worded, a).toContain(a);
    expect(REFUSED.filter((a) => NOT_MEASURED[a] !== undefined)).toEqual([]);
    for (const [a, why] of Object.entries(NOT_MEASURED)) expect(why.length, a).toBeGreaterThan(30);
    // The routes left unmeasured stay few and named: a new one is a decision, not a gap.
    expect(Object.keys(NOT_MEASURED).sort()).toEqual(['GET /api/bulk/runs/:id/spread-hosts', 'GET /api/oauth/connect/:id']);
    expect(MEASURED().length).toBeGreaterThan(70);
  });

  it('is refused to a mandate where it says so', async () => {
    const answered: string[] = [];
    for (const action of REFUSED) {
      const res = await ask(pathOf(action));
      await res.arrayBuffer();
      if (res.status !== 403) answered.push(`${action} → ${String(res.status)}`);
    }
    expect(answered).toEqual([]);
  });

  it('measures every other worded route: each field is placed and each kind is declared', async () => {
    const problems: string[] = [];
    for (const action of MEASURED()) {
      const res = await ask(pathOf(action));
      const body = await res.text();
      if (res.status !== 200) { problems.push(`${action}: status ${String(res.status)} ${body.slice(0, 120)}`); continue; }
      const m = measure(action, res.headers.get('content-type') ?? '', body);
      for (const f of m.unknown) problems.push(`${action}: unplaced field ${f}`);
      for (const k of undeclared(CARRIES[action]!, m)) problems.push(`${action}: undeclared ${k}`);
      // A route whose answer carried nothing measured nothing: the seed did not reach it.
      if (m.kinds.size === 0) problems.push(`${action}: empty answer`);
    }
    expect(problems).toEqual([]);
  }, 60_000);

  describe('the check finds what it is for (controls)', () => {
    it('a static route: a declaration without a kind its answer carries is red', async () => {
      const res = await ask('/api/history/runs?limit=500');
      const m = measure('GET /api/history/runs', res.headers.get('content-type') ?? '', await res.text());
      expect(undeclared(['task', 'answer'], m)).toEqual([expect.stringMatching(/^cost \(/)]);
      expect(undeclared(CARRIES['GET /api/history/runs']!, m)).toEqual([]);
    });

    it('a route with a path parameter: the same', async () => {
      const res = await ask(pathOf('GET /api/workflows/:id'));
      const m = measure('GET /api/workflows/:id', res.headers.get('content-type') ?? '', await res.text());
      expect(undeclared(CARRIES['GET /api/workflows/:id']!.filter((k) => k !== 'cost'), m)).toEqual([expect.stringMatching(/^cost \(/)]);
    });

    it('a stream: an event type its declaration leaves out is red, and an unknown one is unplaced', async () => {
      const res = await ask(pathOf('GET /api/runs/:runId/stream'));
      const body = await res.text();
      const m = measure('GET /api/runs/:runId/stream', res.headers.get('content-type') ?? '', body);
      expect(m.kinds.get('thinking')).toBe('event:thinking');
      expect(undeclared(CARRIES['GET /api/runs/:runId/stream']!.filter((k) => k !== 'thinking'), m)).toEqual(['thinking (event:thinking)']);
      expect(measure('GET /api/runs/:runId/stream', 'text/event-stream', 'event: brand_new\ndata: {}\n\n').unknown).toEqual(['event:brand_new']);
    });

    it('a settings page and any route: a field nothing placed is unplaced, also one a known name holds', () => {
      expect(measure('GET /api/backups', 'application/json', '{"backups":[{"brand_new":1}]}').unknown).toEqual(['backups.brand_new']);
      expect(measure('GET /api/threads', 'application/json', '{"threads":[{"brand_new":1}]}').unknown).toEqual(['threads.brand_new']);
      // A name placed on one route only is unplaced on another: `title` means a chat's title here.
      expect(measure('GET /api/backups', 'application/json', '{"title":"x"}').unknown).toEqual(['title']);
    });

    it('keeps every name in one group, and a per-route name out of the groups', () => {
      const all = FIELD_GROUPS.flatMap(([, names]) => names.trim().split(/\s+/));
      expect(all.filter((n, i) => all.indexOf(n) !== i)).toEqual([]);
      // A name every route may hold one way cannot also need placing per route.
      const perRoute = new Set(Object.values(ROUTE_FIELDS).flatMap((r) => Object.keys(r)));
      expect([...perRoute].filter((n) => FIELDS[n] !== undefined && Object.values(ROUTE_FIELDS).every((r) => r[n] === undefined || r[n] === FIELDS[n]))).toEqual([]);
      // The routes taken whole are worded routes that declare that one kind.
      for (const [action, w] of Object.entries(WHOLE)) expect(CARRIES[action], action).toEqual([w.kind]);
    });

    it('every stream event type is sampled, so the stream measurement sees each one', () => {
      expect(Object.keys(STREAM_SAMPLE).sort()).toEqual(Object.keys(STREAM_EVENTS).sort());
      for (const [type, e] of Object.entries(STREAM_SAMPLE)) expect(e.type).toBe(type);
    });
  });
});
