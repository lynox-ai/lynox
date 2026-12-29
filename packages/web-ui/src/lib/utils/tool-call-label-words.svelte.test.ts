import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { HIDDEN_TOOLS, NOUN_ACTION_KEYS, toolCallLabel } from './tool-call-label.js';
import { getLocale, setLocale, t } from '../i18n.svelte.js';

// The chat's tool line names every tool by a word, in German and in English, never by its raw name.

const before = getLocale();
afterEach(() => setLocale(before));

/** [tool, input, German, English] — the word each tool's line reads. */
const WORDS: ReadonlyArray<readonly [string, unknown, string, string]> = [
  ['mail_read', {}, 'Mail gelesen', 'Email read'],
  ['mail_search', {}, 'Mails durchsucht', 'Emails searched'],
  ['mail_reply', {}, 'Antwort auf Mail', 'Reply to email'],
  ['mail_send', {}, 'Neue Mail', 'New email'],
  ['mail_triage', {}, 'Posteingang gesichtet', 'Inbox triaged'],
  ['mail_connect', {}, 'Postfach-Verbindung', 'Mailbox connection'],
  ['inbox_read', {}, 'Posteingang gelesen', 'Inbox read'],
  ['inbox_rule_propose', {}, 'Posteingangsregel vorgeschlagen', 'Inbox rule proposed'],
  ['bulk_plan', {}, 'Massenlauf geplant', 'Bulk run planned'],
  ['bulk_status', {}, 'Stand des Massenlaufs', 'Bulk run status'],
  ['remember', {}, 'Gemerkt', 'Remembered'],
  ['recall', {}, 'Wissen abgerufen', 'Knowledge recalled'],
  ['archive_search', {}, 'Archiv durchsucht', 'Archive searched'],
  ['artifact_delete', {}, 'Artifact-Löschung', 'Artifact deletion'],
  ['artifact_history', {}, 'Versionen angesehen', 'Versions viewed'],
  ['artifact_restore', {}, 'Version wiederhergestellt', 'Version restored'],
  ['ask_secret', {}, 'Zugangsdaten', 'Credentials'],
  ['batch_files', { operation: 'rename' }, 'Dateien umbenannt', 'Files renamed'],
  ['batch_files', { operation: 'move' }, 'Dateien verschoben', 'Files moved'],
  ['batch_files', { operation: 'transform' }, 'Text in Dateien ersetzt', 'Text replaced in files'],
  ['batch_files', undefined, 'Dateien bearbeitet', 'Files processed'],
  ['calendar_read', {}, 'Kalender gelesen', 'Calendar read'],
  ['contacts_save', {}, 'Kontakt gespeichert', 'Contact saved'],
  ['contacts_search', {}, 'Kontakte durchsucht', 'Contacts searched'],
  ['data_store_delete', {}, 'Zeilen-Löschung', 'Row deletion'],
  ['data_store_drop', {}, 'Tabellen-Löschung', 'Table deletion'],
  ['diagnose_workflow_run', {}, 'Workflow-Lauf geprüft', 'Workflow run checked'],
  ['edit_file', {}, 'Datei geändert', 'File edited'],
  ['export_workflow', {}, 'Workflow exportiert', 'Workflow exported'],
  ['google_docs', {}, 'Google Docs', 'Google Docs'],
  ['google_drive', {}, 'Google Drive', 'Google Drive'],
  ['google_sheets', {}, 'Google Sheets', 'Google Sheets'],
  ['import_workflow', {}, 'Workflow importiert', 'Workflow imported'],
  ['media_process', {}, 'Medien verarbeitet', 'Media processed'],
  ['memory_block_edit', {}, 'Wissens-Änderung', 'Knowledge edit'],
  ['memory_delete', {}, 'Wissens-Löschung', 'Knowledge deletion'],
  ['memory_focus', { subject: 'Acme' }, 'Fokus gesetzt', 'Focus set'],
  ['memory_focus', {}, 'Fokus aufgehoben', 'Focus cleared'],
  ['memory_focus', undefined, 'Fokus', 'Focus'],
  ['memory_list', {}, 'Wissen durchgesehen', 'Knowledge browsed'],
  ['memory_promote', {}, 'Wissens-Hochstufung', 'Knowledge promotion'],
  ['memory_retire', {}, 'Wissens-Rückzug', 'Knowledge retirement'],
  ['recall_tool_result', {}, 'Früheres Ergebnis geholt', 'Earlier result fetched'],
  ['save_workflow', {}, 'Workflow gespeichert', 'Workflow saved'],
  ['set_thread_context', { project: 'Relaunch' }, 'Projekt gesetzt', 'Project set'],
  ['set_thread_context', { clear: true }, 'Projekt aufgehoben', 'Project cleared'],
  ['set_thread_context', undefined, 'Projekt', 'Project'],
  ['subjects_merge', {}, 'Zusammenführung', 'Merge'],
  ['task_list', {}, 'Aufgaben angesehen', 'Tasks listed'],
  ['task_update', {}, 'Aufgabe aktualisiert', 'Task updated'],
  ['update_workflow_steps', {}, 'Workflow-Änderung', 'Workflow edit'],
];

describe('the word each tool line reads', () => {
  it.each(WORDS)('%s (%j): %s / %s', (tool, input, de, en) => {
    setLocale('de');
    expect(toolCallLabel(tool, input, t)?.action).toBe(de);
    setLocale('en');
    expect(toolCallLabel(tool, input, t)?.action).toBe(en);
  });

  it('names an inbox zone in the reader\'s language', () => {
    setLocale('de');
    expect(toolCallLabel('inbox_read', { action: 'list', bucket: 'requires_user' }, t)?.subject).toBe('Braucht dich');
    setLocale('en');
    expect(toolCallLabel('inbox_read', { action: 'list', bucket: 'requires_user' }, t)?.subject).toBe('Needs you');
  });
});

/** The tools the engine defines by a literal name, read from its sources: `definition: { name: '…' }`. */
function definedToolNames(): string[] {
  // The test runs from the repo root or from this package; the engine's sources sit at the root.
  let root = process.cwd();
  while (!existsSync(join(root, 'src/tools/builtin')) && dirname(root) !== root) root = dirname(root);
  const names = new Set<string>();
  for (const entry of readdirSync(join(root, 'src'), { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.ts') || entry.name.endsWith('.test.ts')) continue;
    const text = readFileSync(join(entry.parentPath, entry.name), 'utf8');
    for (const m of text.matchAll(/definition:\s*\{\s*name:\s*'([a-z_]+)'/g)) names.add(m[1]!);
  }
  return [...names].sort();
}

/**
 * Tools that still show their raw name. This list may only shrink: a tool that gets a word must
 * leave it, and a new tool without a word fails the check below instead of joining it.
 */
const STILL_RAW: readonly string[] = [];

describe('every tool defined by a literal name', () => {
  const tools = definedToolNames().filter((name) => !HIDDEN_TOOLS.has(name));

  it('finds the engine\'s tools', () => {
    expect(tools.length).toBeGreaterThan(50);
    expect(tools).toEqual(expect.arrayContaining(['mail_send', 'remember', 'bulk_plan', 'api_setup']));
  });

  it.each(['de', 'en'] as const)('reads a word, not its raw name and not empty, with and without input (%s)', (locale) => {
    setLocale(locale);
    const raw: string[] = [];
    for (const name of tools) {
      for (const input of [undefined, {}]) {
        const word = toolCallLabel(name, input, t)?.action ?? '';
        if (word === '' || word === name || /^tool\./.test(word)) raw.push(`${name} (${input === undefined ? 'no input' : '{}'}): "${word}"`);
      }
    }
    expect(raw.filter((line) => !STILL_RAW.some((name) => line.startsWith(`${name} `)))).toEqual([]);
  });

  it('lists only tools that are still raw', () => {
    setLocale('en');
    for (const name of STILL_RAW) expect(toolCallLabel(name, {}, t)?.action).toBe(name);
  });
});

/** [tool, input, German, English] — the word a FAILED call's line reads. */
const FAILED_WORDS: ReadonlyArray<readonly [string, unknown, string, string]> = [
  ['data_store_insert', {}, 'Daten speichern fehlgeschlagen', 'Could not store data'],
  ['data_store_create', {}, 'Tabelle erstellen fehlgeschlagen', 'Could not create table'],
  ['memory_store', {}, 'Merken fehlgeschlagen', 'Could not store in memory'],
  ['remember', {}, 'Merken fehlgeschlagen', 'Could not store in memory'],
  ['memory_recall', {}, 'Wissen abrufen fehlgeschlagen', 'Could not recall knowledge'],
  ['recall', {}, 'Wissen abrufen fehlgeschlagen', 'Could not recall knowledge'],
  ['memory_update', {}, 'Wissen aktualisieren fehlgeschlagen', 'Could not update knowledge'],
  ['write_file', {}, 'Datei schreiben fehlgeschlagen', 'Could not write file'],
  ['read_file', {}, 'Datei lesen fehlgeschlagen', 'Could not read file'],
  ['edit_file', {}, 'Datei ändern fehlgeschlagen', 'Could not edit file'],
  ['spawn_agent', {}, 'Delegieren fehlgeschlagen', 'Could not delegate'],
  ['artifact_save', {}, 'Artifact speichern fehlgeschlagen', 'Could not save artifact'],
  ['task_create', {}, 'Aufgabe erstellen fehlgeschlagen', 'Could not create task'],
  ['task_update', {}, 'Aufgabe aktualisieren fehlgeschlagen', 'Could not update task'],
  ['task_list', {}, 'Aufgaben ansehen fehlgeschlagen', 'Could not list tasks'],
  ['plan_task', {}, 'Plan erstellen fehlgeschlagen', 'Could not create plan'],
  ['data_store_query', {}, 'Daten abfragen fehlgeschlagen', 'Could not query data'],
  ['mail_read', {}, 'Mail lesen fehlgeschlagen', 'Could not read email'],
  ['mail_search', {}, 'Mailsuche fehlgeschlagen', 'Could not search emails'],
  ['mail_triage', {}, 'Posteingang sichten fehlgeschlagen', 'Could not triage inbox'],
  ['inbox_read', {}, 'Posteingang lesen fehlgeschlagen', 'Could not read inbox'],
  ['inbox_rule_propose', {}, 'Posteingangsregel vorschlagen fehlgeschlagen', 'Could not propose inbox rule'],
  ['bulk_plan', {}, 'Massenlauf planen fehlgeschlagen', 'Could not plan bulk run'],
  ['archive_search', {}, 'Archivsuche fehlgeschlagen', 'Could not search archive'],
  ['memory_list', {}, 'Wissen durchsehen fehlgeschlagen', 'Could not browse knowledge'],
  ['memory_focus', { subject: 'Acme' }, 'Fokus setzen fehlgeschlagen', 'Could not set focus'],
  ['memory_focus', {}, 'Fokus aufheben fehlgeschlagen', 'Could not clear focus'],
  ['set_thread_context', { project: 'Relaunch' }, 'Projekt setzen fehlgeschlagen', 'Could not set project'],
  ['set_thread_context', { clear: true }, 'Projekt aufheben fehlgeschlagen', 'Could not clear project'],
  ['artifact_history', {}, 'Versionen ansehen fehlgeschlagen', 'Could not view versions'],
  ['artifact_restore', {}, 'Version wiederherstellen fehlgeschlagen', 'Could not restore version'],
  ['batch_files', { operation: 'rename' }, 'Dateien umbenennen fehlgeschlagen', 'Could not rename files'],
  ['batch_files', { operation: 'move' }, 'Dateien verschieben fehlgeschlagen', 'Could not move files'],
  ['batch_files', { operation: 'transform' }, 'Text in Dateien ersetzen fehlgeschlagen', 'Could not replace text in files'],
  ['batch_files', {}, 'Dateien bearbeiten fehlgeschlagen', 'Could not process files'],
  ['media_process', {}, 'Medien verarbeiten fehlgeschlagen', 'Could not process media'],
  ['recall_tool_result', {}, 'Früheres Ergebnis holen fehlgeschlagen', 'Could not fetch earlier result'],
  ['contacts_save', {}, 'Kontakt speichern fehlgeschlagen', 'Could not save contact'],
  ['contacts_search', {}, 'Kontaktsuche fehlgeschlagen', 'Could not search contacts'],
  ['calendar_read', {}, 'Kalender lesen fehlgeschlagen', 'Could not read calendar'],
  ['diagnose_workflow_run', {}, 'Workflow-Lauf prüfen fehlgeschlagen', 'Could not check workflow run'],
  ['export_workflow', {}, 'Workflow exportieren fehlgeschlagen', 'Could not export workflow'],
  ['import_workflow', {}, 'Workflow importieren fehlgeschlagen', 'Could not import workflow'],
  ['save_workflow', {}, 'Workflow speichern fehlgeschlagen', 'Could not save workflow'],
];

/** Tools named by a noun (or by no claim of success): a failed call keeps the word, the ✗ says it. */
const NOUN_WORDS: ReadonlyArray<readonly [string, string, string]> = [
  ['bash', 'Befehl', 'Command'],
  ['http_request', 'API-Anfrage', 'API request'],
  ['api_setup', 'API-Verbindungen', 'API connections'],
  ['mail_reply', 'Antwort auf Mail', 'Reply to email'],
  ['mail_send', 'Neue Mail', 'New email'],
  ['memory_delete', 'Wissens-Löschung', 'Knowledge deletion'],
  ['google_docs', 'Google Docs', 'Google Docs'],
  ['web_research', 'Web-Recherche', 'Web search'],
];

describe('the word a failed call\'s line reads', () => {
  it.each(FAILED_WORDS)('%s (%j): %s / %s', (tool, input, de, en) => {
    for (const outcome of ['error', 'unsuccessful'] as const) {
      setLocale('de');
      expect(toolCallLabel(tool, input, t, outcome)?.action).toBe(de);
      setLocale('en');
      expect(toolCallLabel(tool, input, t, outcome)?.action).toBe(en);
    }
  });

  it.each(NOUN_WORDS)('%s keeps its noun: %s / %s', (tool, de, en) => {
    setLocale('de');
    expect(toolCallLabel(tool, {}, t, 'error')?.action).toBe(de);
    setLocale('en');
    expect(toolCallLabel(tool, {}, t, 'error')?.action).toBe(en);
  });

  it('keeps the subject of a failed call', () => {
    setLocale('de');
    expect(toolCallLabel('write_file', { path: '/workspace/a/labels.txt' }, t, 'error'))
      .toEqual({ action: 'Datei schreiben fehlgeschlagen', subject: 'labels.txt', failed: true });
  });

  it('marks only a failed form as one, never a noun or a raw name', () => {
    setLocale('de');
    expect(toolCallLabel('write_file', {}, t, 'unsuccessful')?.failed).toBe(true);
    expect(toolCallLabel('bash', { command: 'npm test' }, t, 'unsuccessful')?.failed).toBeUndefined();
    expect(toolCallLabel('some_new_tool', {}, t, 'error')?.failed).toBeUndefined();
    expect(toolCallLabel('write_file', {}, t, 'ok')?.failed).toBeUndefined();
  });

  it('reads the success word for a call that succeeded or still runs', () => {
    setLocale('de');
    expect(toolCallLabel('write_file', {}, t, 'ok')?.action).toBe('Datei geschrieben');
    expect(toolCallLabel('write_file', {}, t)?.action).toBe('Datei geschrieben');
  });

  it('keeps the raw name of a tool without a word', () => {
    setLocale('de');
    expect(toolCallLabel('some_new_tool', {}, t, 'error')?.action).toBe('some_new_tool');
  });

  it('falls back to "step failed" for a success word without its own failed form', () => {
    setLocale('de');
    const without = (key: string): string => (key.endsWith('_failed') && key !== 'tool.step_failed' ? key : t(key));
    expect(toolCallLabel('write_file', {}, without, 'error')?.action).toBe('Schritt fehlgeschlagen');
    setLocale('en');
    expect(toolCallLabel('write_file', {}, without, 'error')?.action).toBe('Step failed');
  });
});

/** Every `tool.*` key the i18n table defines, read from its source. */
function toolKeys(): string[] {
  const source = readFileSync(join(dirname(new URL(import.meta.url).pathname), '../i18n.svelte.ts'), 'utf8');
  return [...source.matchAll(/^\s*'(tool\.[a-z_]+)':/gm)].map((m) => m[1]!);
}

describe('every success word under tool.*', () => {
  it('has a failed form in German and English, unless it is a noun', () => {
    const keys = toolKeys();
    expect(keys.length).toBeGreaterThan(60);
    const missing: string[] = [];
    for (const key of keys) {
      if (key.endsWith('_failed') || NOUN_ACTION_KEYS.has(key)) continue;
      for (const locale of ['de', 'en'] as const) {
        setLocale(locale);
        const failed = t(`${key}_failed`);
        if (failed === `${key}_failed` || failed === '') missing.push(`${key} (${locale})`);
      }
    }
    expect(missing).toEqual([]);
  });

  it('lists as nouns only keys that exist', () => {
    const keys = new Set(toolKeys());
    expect([...NOUN_ACTION_KEYS].filter((key) => !keys.has(key))).toEqual([]);
  });
});
