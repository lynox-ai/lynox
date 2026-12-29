/**
 * Per-tool inline label rendering for chat tool calls.
 *
 * Extracted from `ChatView.svelte` so the labelling rules can be unit-tested
 * without booting Svelte runes. The component still does the i18n lookup +
 * the actual rendering — this helper just maps `(tool name, input)` to the
 * pieces of text that go into the bubble.
 *
 * For trust + debugging UX (see HN-launch hardening), `memory_recall` is
 * deliberately rendered as a discrete tool call here. The pipeline that gets
 * it on screen (StreamProcessor → SSE → chat store → ChatView) is
 * regression-tested in `stream.test.ts` and this file's `.test.ts` so a
 * future "hide internal tools" refactor can't silently bury it.
 */

/** Tools hidden from inline display (truly redundant or noisy). */
export const HIDDEN_TOOLS: ReadonlySet<string> = new Set([
  'artifact_list',
  'data_store_list',
  // Terminal follow-up-chips tool: its output is the pills, not a tool card.
  'suggest_follow_ups',
]);

/** Result of label resolution. `null` = render nothing (tool is hidden). */
export interface ToolLabelParts {
  /** Translated action verb, e.g. "Knowledge recalled". */
  action: string;
  /** Subject text — empty string is OK (renders no separator). */
  subject: string;
  /** Set when `action` is a failed form („Datei schreiben fehlgeschlagen“): the word itself says
   *  the call did not succeed. A noun or a raw name never is one, so its row must say it. */
  failed?: true;
}

/** Translator function shape — accepts an i18n key, returns the rendered string. */
export type Translator = (key: string) => string;

/**
 * Stringify a tool-input field that might be missing. Plain `String(x)`
 * turns `undefined` into the literal `"undefined"`, which leaked into the
 * memory_recall bubble whenever the LLM omitted the optional `query` arg
 * (see `src/tools/builtin/memory.ts` — query is optional; namespace-only
 * is a valid recall path).
 */
function strOrEmpty(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  return String(value);
}

/**
 * Build the inline label for memory_recall: the query, cut, as subject. Without a
 * query the call reads its namespace's latest entries; the namespace is an internal
 * value, so the line names no subject then and reads as the word alone.
 */
function memoryRecallLabel(input: Record<string, unknown> | undefined): LabelKey {
  return { key: 'tool.knowledge_recalled', subject: cut(strOrEmpty(input?.['query'])) };
}

function lastPathSegment(path: string): string {
  const parts = path.split('/');
  return parts[parts.length - 1] ?? '';
}

/**
 * The longest subject the line shows; a longer one is cut and ends in „…“. A file name is
 * never cut: it is short, and a cut one loses its extension.
 */
const SUBJECT_MAX = 50;

/** `text` as the characters a reader sees; code points where the browser has no `Intl.Segmenter`. */
function graphemes(text: string): string[] {
  if (typeof Intl.Segmenter !== 'function') return Array.from(text);
  return Array.from(new Intl.Segmenter('und', { granularity: 'grapheme' }).segment(text), (part) => part.segment);
}

/**
 * How much of a text is looked at before it is cut: a few code units per character the line can
 * show. A model can write a subject of megabytes (a heredoc, a stored note); splitting all of it
 * into characters on every render would stall the chat.
 */
const SUBJECT_UNITS_MAX = SUBJECT_MAX * 4;

/**
 * The longest one character may be, in code units. Longer is a base with a pile of combining
 * marks, which draws over the rows around it; it keeps its base. The longest emoji sequences
 * (a family, a couple with skin tones) stay below it.
 */
const CHAR_UNITS_MAX = 24;

/** `text` as characters, each at most {@link CHAR_UNITS_MAX} code units (else its base alone). */
function boundedChars(text: string): string[] {
  return graphemes(text).map((char) => (char.length > CHAR_UNITS_MAX ? String.fromCodePoint(char.codePointAt(0) ?? 0x20) : char));
}

/**
 * A file name as the line shows it: whole, as long as a line could ever show it. A longer one (a
 * name of megabytes is still one) keeps its end, so the extension stays, after „…“.
 */
function boundName(name: string): string {
  const trimmed = name.trim();
  if (trimmed.length <= SUBJECT_UNITS_MAX) return boundedChars(trimmed).join('');
  // Clipped from the front by code units, the first character may be a piece of one: it goes.
  return `…${boundedChars(trimmed.slice(-SUBJECT_UNITS_MAX)).slice(1).join('')}`;
}

/** The file name at the end of `path`, bounded as {@link boundName} does. */
function fileName(path: string): string {
  return boundName(lastPathSegment(path));
}

/**
 * `text` trimmed, at most {@link SUBJECT_MAX} characters, ending in „…“ when it was cut.
 * Counted by what a reader sees as one character, so a cut does not split an emoji or a flag.
 */
function cut(text: string): string {
  const trimmed = text.trim();
  const clipped = trimmed.length > SUBJECT_UNITS_MAX;
  const chars = boundedChars(clipped ? trimmed.slice(0, SUBJECT_UNITS_MAX) : trimmed);
  // Clipped by code units, the last character may be a piece of one: it goes, and the cut shows.
  if (clipped) return `${chars.slice(0, Math.min(chars.length - 1, SUBJECT_MAX - 1)).join('')}…`;
  return chars.length > SUBJECT_MAX ? `${chars.slice(0, SUBJECT_MAX - 1).join('')}…` : chars.join('');
}

/** The first of `fields` that holds text, cut. */
function firstOf(input: Record<string, unknown> | undefined, ...fields: string[]): string {
  for (const field of fields) {
    const value = strOrEmpty(input?.[field]).trim();
    if (value.length > 0) return cut(value);
  }
  return '';
}

/** The profile an api_setup call is about: `id`, or the id of the profile it writes; else none. */
function apiProfileId(input: Record<string, unknown> | undefined): string {
  const id = strOrEmpty(input?.['id']).trim();
  if (id.length > 0) return id;
  const profile = input?.['profile'];
  if (typeof profile !== 'object' || profile === null) return '';
  return strOrEmpty((profile as Record<string, unknown>)['id']).trim();
}

/** The inbox zones by the bucket names the tool takes, as the inbox page names them. */
const INBOX_ZONE_KEYS: Readonly<Record<string, string>> = {
  requires_user: 'inbox.zone_needs_you',
  draft_ready: 'inbox.zone_drafted',
  auto_handled: 'inbox.zone_handled',
};

function inboxReadSubject(input: Record<string, unknown> | undefined, t: Translator): string {
  if (input?.['action'] === 'item') return '';
  const bucket = strOrEmpty(input?.['bucket']);
  // Own keys only: a bucket named `constructor` or `__proto__` is no zone.
  return Object.hasOwn(INBOX_ZONE_KEYS, bucket) ? t(INBOX_ZONE_KEYS[bucket] ?? '') : '';
}

/** Where a bulk run works: the API host, the collection, or the file it reads its list from. */
function bulkPlanSubject(input: Record<string, unknown> | undefined): string {
  switch (input?.['target_system']) {
    case 'http':       return firstOf(input, 'target_host');
    case 'data_store': return firstOf(input, 'target_collection');
    case 'workspace':  return fileName(strOrEmpty(input?.['source_file']));
    default:           return '';
  }
}

function batchFilesAction(input: Record<string, unknown> | undefined): string {
  switch (input?.['operation']) {
    case 'rename':    return 'tool.files_renamed';
    case 'move':      return 'tool.files_moved';
    case 'transform': return 'tool.files_text_replaced';
    default:          return 'tool.files_processed';
  }
}

function googleDriveSubject(input: Record<string, unknown> | undefined): string {
  switch (input?.['action']) {
    case 'search':     return firstOf(input, 'query');
    case 'upload':     return boundName(strOrEmpty(input?.['file_name']));
    case 'create_doc': return firstOf(input, 'file_name');
    default:           return '';
  }
}

function subjectsMergeSubject(input: Record<string, unknown> | undefined): string {
  const duplicate = strOrEmpty(input?.['duplicate']).trim();
  const canonical = strOrEmpty(input?.['canonical']).trim();
  return duplicate && canonical ? cut(`${duplicate} → ${canonical}`) : '';
}

/**
 * The i18n key of a tool call's word, and its subject. `raw` marks a tool without a word, whose
 * key is its own name.
 */
interface LabelKey {
  key: string;
  subject: string;
  raw?: true;
}

/**
 * How a call ended, as its line shows it: `ok` (done, or still running), `unsuccessful` (it
 * returned without doing what was asked) or `error`.
 */
export type ToolOutcome = 'ok' | 'unsuccessful' | 'error';

/**
 * The words that name a tool by a noun, or by what it is about to do, not by a participle that
 * says it worked. A failed call keeps these: for an error the ✗ beside them says it failed,
 * for a call that came back without success the row's words do. Every other word under
 * `tool.*` has a failed form under `<key>_failed`; a test fails on one that has neither, so a new tool cannot show a success word beside a ✗.
 */
export const NOUN_ACTION_KEYS: ReadonlySet<string> = new Set([
  'tool.command',
  'tool.api_request',
  'tool.api_profiles',
  'tool.mail_reply',
  'tool.mail_new',
  'tool.mailbox_connection',
  'tool.bulk_status',
  'tool.keyword_card_propose',
  'tool.knowledge_edit',
  'tool.knowledge_deletion',
  'tool.knowledge_promotion',
  'tool.knowledge_retirement',
  'tool.focus',
  'tool.merge',
  'tool.project',
  'tool.artifact_deletion',
  'tool.rows_deletion',
  'tool.table_deletion',
  'tool.credentials',
  'tool.google_docs',
  'tool.google_drive',
  'tool.google_sheets',
  'tool.workflow_edit',
  'tool.web_search',
  'tool.pipeline',
  'tool.question',
  'tool.calendar',
  // The fallback itself.
  'tool.step_failed',
]);

/**
 * The word of a call that did not succeed: the failed form of a success word („Datei schreiben
 * fehlgeschlagen“), the word itself for a noun, „Schritt fehlgeschlagen“ for a success word whose
 * failed form is missing. A tool without a word keeps its raw name.
 */
function failedAction(label: LabelKey, t: Translator): string {
  if (label.raw === true) return label.key;
  if (NOUN_ACTION_KEYS.has(label.key)) return t(label.key);
  const failedKey = `${label.key}_failed`;
  const failed = t(failedKey);
  return failed === failedKey || failed === '' ? t('tool.step_failed') : failed;
}

/**
 * Map a tool call to its inline label. Returns `null` for hidden tools.
 *
 * `outcome` is how the call ended; a call that did not succeed reads its failed form, so its
 * line never claims what did not happen. Without one (the side panel) the label is the
 * success word.
 */
export function toolCallLabel(
  toolName: string,
  input: unknown,
  t: Translator,
  outcome: ToolOutcome = 'ok',
): ToolLabelParts | null {
  const label = labelKey(toolName, input, t);
  if (!label) return null;
  if (outcome === 'ok') return { action: label.raw === true ? label.key : t(label.key), subject: label.subject };
  const action = failedAction(label, t);
  if (label.raw === true || NOUN_ACTION_KEYS.has(label.key)) return { action, subject: label.subject };
  return { action, subject: label.subject, failed: true };
}

/**
 * The key and subject of a tool call's label. Returns `null` for hidden tools.
 *
 * Parallel to `TOOL_DISPLAY_NAMES` in `core/src/types/modes.ts` but renders
 * to <action> + <subject> rather than a single label — kept here because the
 * subject extraction differs per tool (input field name, slicing rules).
 *
 * The side panel calls this without an input, so every label holds without one.
 * A subject is only ever a readable field: never an opaque id, a mail's text, a
 * secret's value or a raw enum value. A tool that asks before it acts is named by
 * a noun ("New email"), since a declined call still shows the done mark; so is a tool
 * with several actions ("Google Drive", "Credentials") and one that reports a state
 * ("Bulk run status"). A file name is shown whole; other free text is cut at 50.
 */
function labelKey(
  toolName: string,
  input: unknown,
  t: Translator,
): LabelKey | null {
  if (HIDDEN_TOOLS.has(toolName)) return null;
  const inp = (typeof input === 'object' && input !== null)
    ? input as Record<string, unknown>
    : undefined;

  switch (toolName) {
    case 'data_store_query':  return { key: 'tool.data_queried',    subject: firstOf(inp, 'collection') };
    case 'data_store_insert': return { key: 'tool.data_stored',     subject: firstOf(inp, 'collection') };
    case 'data_store_create': return { key: 'tool.table_created',   subject: firstOf(inp, 'name') };
    case 'memory_store':      return { key: 'tool.remembered',      subject: cut(strOrEmpty(inp?.['content'])) };
    case 'memory_recall':     return memoryRecallLabel(inp);
    case 'memory_update':     return { key: 'tool.knowledge_updated', subject: '' };
    case 'write_file':        return { key: 'tool.file_written',    subject: fileName(strOrEmpty(inp?.['path'])) };
    case 'read_file':         return { key: 'tool.file_read',       subject: fileName(strOrEmpty(inp?.['path'])) };
    case 'bash':              return { key: 'tool.command',         subject: cut(strOrEmpty(inp?.['command'])) };
    case 'http_request':      return { key: 'tool.api_request',     subject: cut(`${strOrEmpty(inp?.['method']) || 'GET'} ${strOrEmpty(inp?.['url'])}`) };
    case 'web_research':      return { key: 'tool.web_search',      subject: cut(strOrEmpty(inp?.['query'])) };
    case 'run_workflow':      return { key: 'tool.pipeline',        subject: firstOf(inp, 'name') };
    case 'spawn_agent':       return { key: 'tool.delegated',       subject: cut(strOrEmpty(inp?.['task'])) };
    case 'artifact_save':     return { key: 'tool.artifact_saved',  subject: cut(strOrEmpty(inp?.['title'])) };
    case 'task_create':       return { key: 'tool.task_created',    subject: cut(strOrEmpty(inp?.['title'])) };
    case 'ask_user':          return { key: 'tool.question',        subject: '' };
    case 'plan_task':         return { key: 'tool.plan_created',    subject: '' };
    case 'google_calendar':   return { key: 'tool.calendar',        subject: '' };
    case 'api_setup':         return { key: 'tool.api_profiles',    subject: apiProfileId(inp).slice(0, 64) };

    // Mail and inbox.
    case 'mail_read':          return { key: 'tool.mail_read',           subject: '' };
    case 'mail_search':        return { key: 'tool.mails_searched',      subject: firstOf(inp, 'text', 'subject', 'from') };
    case 'mail_reply':         return { key: 'tool.mail_reply',          subject: '' };
    case 'mail_send':          return { key: 'tool.mail_new',            subject: firstOf(inp, 'subject') };
    case 'mail_triage':        return { key: 'tool.inbox_triaged',       subject: '' };
    case 'mail_connect':       return { key: 'tool.mailbox_connection',  subject: firstOf(inp, 'email') };
    case 'inbox_read':         return { key: 'tool.inbox_read',          subject: inboxReadSubject(inp, t) };
    case 'inbox_rule_propose': return { key: 'tool.inbox_rule_proposed', subject: firstOf(inp, 'name') };

    // Bulk runs.
    case 'bulk_plan':   return { key: 'tool.bulk_planned', subject: bulkPlanSubject(inp) };
    case 'bulk_status': return { key: 'tool.bulk_status',  subject: '' };

    // Search term lists from a store's catalog.
    case 'keyword_card_propose': return { key: 'tool.keyword_card_propose', subject: '' };

    // Knowledge.
    case 'remember':          return { key: 'tool.remembered',           subject: firstOf(inp, 'subject', 'text') };
    case 'recall':            return { key: 'tool.knowledge_recalled',   subject: firstOf(inp, 'query') };
    case 'archive_search':    return { key: 'tool.archive_searched',     subject: firstOf(inp, 'query') };
    case 'memory_block_edit': return { key: 'tool.knowledge_edit',       subject: '' };
    case 'memory_delete':     return { key: 'tool.knowledge_deletion',   subject: firstOf(inp, 'pattern') };
    case 'memory_list':       return { key: 'tool.knowledge_browsed',    subject: firstOf(inp, 'pattern') };
    case 'memory_promote':    return { key: 'tool.knowledge_promotion',  subject: firstOf(inp, 'content_pattern') };
    case 'memory_retire':     return { key: 'tool.knowledge_retirement', subject: '' };
    case 'memory_focus':
      if (inp === undefined) return { key: 'tool.focus', subject: '' };
      return firstOf(inp, 'subject')
        ? { key: 'tool.focus_set', subject: firstOf(inp, 'subject') }
        : { key: 'tool.focus_cleared', subject: '' };
    case 'subjects_merge':    return { key: 'tool.merge',                subject: subjectsMergeSubject(inp) };
    case 'set_thread_context':
      if (inp === undefined) return { key: 'tool.project', subject: '' };
      // As the tool reads it: any truthy `clear` clears.
      if (inp['clear']) return { key: 'tool.project_cleared', subject: '' };
      return { key: 'tool.project_set', subject: firstOf(inp, 'project', 'customer') };

    // Artifacts, data, files.
    case 'artifact_delete':    return { key: 'tool.artifact_deletion',   subject: '' };
    case 'artifact_history':   return { key: 'tool.versions_viewed',     subject: '' };
    case 'artifact_restore':   return { key: 'tool.version_restored',    subject: '' };
    case 'data_store_delete':  return { key: 'tool.rows_deletion',       subject: firstOf(inp, 'collection') };
    case 'data_store_drop':    return { key: 'tool.table_deletion',      subject: firstOf(inp, 'collection') };
    case 'edit_file':          return { key: 'tool.file_edited',         subject: fileName(strOrEmpty(inp?.['path'])) };
    case 'batch_files':        return { key: batchFilesAction(inp),      subject: firstOf(inp, 'pattern') };
    case 'media_process':      return { key: 'tool.media_processed',     subject: fileName(strOrEmpty(inp?.['input'])) };
    case 'recall_tool_result': return { key: 'tool.earlier_result_fetched', subject: '' };

    // Contacts, calendar, credentials.
    case 'contacts_save':   return { key: 'tool.contact_saved',     subject: firstOf(inp, 'name') };
    case 'contacts_search': return { key: 'tool.contacts_searched', subject: firstOf(inp, 'query', 'email') };
    case 'calendar_read':   return { key: 'tool.calendar_read',     subject: firstOf(inp, 'calendar') };
    case 'ask_secret':      return { key: 'tool.credentials',       subject: inp?.['action'] === 'list' ? '' : firstOf(inp, 'name') };

    // Google Workspace: several actions each, so a noun.
    case 'google_docs':   return { key: 'tool.google_docs',   subject: inp?.['action'] === 'create' ? firstOf(inp, 'title') : '' };
    case 'google_drive':  return { key: 'tool.google_drive',  subject: googleDriveSubject(inp) };
    case 'google_sheets': return { key: 'tool.google_sheets', subject: inp?.['action'] === 'create' ? firstOf(inp, 'title') : firstOf(inp, 'range') };

    // Workflows and tasks.
    case 'diagnose_workflow_run': return { key: 'tool.workflow_run_checked',   subject: '' };
    case 'export_workflow':       return { key: 'tool.workflow_exported',      subject: '' };
    case 'import_workflow':       return { key: 'tool.workflow_imported',      subject: '' };
    case 'save_workflow':         return { key: 'tool.workflow_saved',         subject: firstOf(inp, 'name') };
    case 'update_workflow_steps': return { key: 'tool.workflow_edit',          subject: '' };
    case 'task_list':             return { key: 'tool.tasks_listed',           subject: '' };
    case 'task_update':           return { key: 'tool.task_updated',           subject: firstOf(inp, 'title') };

    default:                  return { key: toolName, subject: '', raw: true };
  }
}
