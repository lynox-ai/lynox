/**
 * The engine's own sentences in a confirmation dialog, in each language a dialog can take.
 *
 * The language is decided once, where the question is posed, by the instance's notice
 * language (`noticeLanguage`, the rule the engine's other owner-facing texts follow), and
 * frozen into the text that is shown, stored and pushed. Only the shown text is translated:
 * the warning the audit and the `[BLOCKED` checks read stays English, so its readers do not
 * depend on the language. The shown marker is said in the language too (`[GESPERRT` in German);
 * nothing reads it from the shown text.
 *
 * Values (paths, commands, hosts, names) are never translated: they are what the agent or
 * the person wrote.
 */

import type { ConsentAction, ConsentKey, ConsentKind } from '../contract/prompt.js';
import type { NoticeLanguage } from '../core/notice-language.js';
import type { SendRoleKind, SendSlot } from '../core/profile-secret-view.js';
import { joinPrompts, promptFrame, pv, shortLinePrompt, singleLine } from '../core/prompt-value.js';
import { PROMPT_TEXT_BRAND, type PromptText } from '../types/agent.js';

/** The language a confirmation dialog is asked in. */
export type DialogLanguage = NoticeLanguage;

/** The quotation marks of each dialog language, opening and closing: a value is quoted as its
 *  readers write it. */
export const QUOTE_MARKS: Readonly<Record<DialogLanguage, readonly [open: string, close: string]>> = { en: ['“', '”'], de: ['„', '“'] };

/** `\` and every character that reads as a double quotation mark (the straight one, both
 *  languages' marks, and their lookalikes), so a value cannot close the marks around it. */
const QUOTE_LIKE = /[\\"“”„‟″‶＂〝〞〟〃ˮ״❝❞❠ʺ˝˵˶⹂🙶🙷🙸‴‷⁗\u{030B}\u{030E}\u{030F}]/gu;

/** `text` as it stands between a dialog's quotation marks: each quote-like character escaped. */
export function escapeQuoted(text: string): string {
  return text.replace(QUOTE_LIKE, (c) => `\\${c}`);
}

/** Whether `text` already ends a sentence (or a `[…]` marker), so no full stop is added after it. */
export function endsSentence(text: string): boolean {
  return /[.!?…\]]$/u.test(text.trimEnd());
}

/** The longest a profile's name is shown in a question, "…" included and before escaping: a long
 *  name cannot push the disclosure after it out of view. Counted as a reader counts characters (a
 *  flag or an emoji with its modifier is one), and in code points too, since one such character
 *  can carry any number of marks. */
const PROFILE_NAME_MAX = 64;
const PROFILE_NAME_CODE_POINTS_MAX = 256;

const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

const codePoints = (text: string): number => Array.from(text).length;

/** A profile's name as a question quotes it: on one line, composed (so a letter written with a
 *  separate mark is one letter, not a letter and an escaped mark), within both limits, then
 *  escaped. Only a bounded head of the name is segmented, however long the name is. A name that
 *  is not a string (a tool's input is not checked for its type) is shown as its text, so the
 *  question is still asked. */
function shownName(name: string): string {
  // Composing costs more than linear time on a long run of marks, so only a raw head is composed.
  // Composing joins at most four code units into one code point, so three times the head below
  // (1542 units) still holds more than the limit once composed, or the whole name.
  const raw = singleLine(String(name)).trimStart();
  const text = raw.slice(0, 3 * (2 * PROFILE_NAME_CODE_POINTS_MAX + 2)).normalize('NFC').trimEnd();
  // Twice the limit in code units holds more than the limit in code points, or the whole name.
  const head = text.slice(0, 2 * PROFILE_NAME_CODE_POINTS_MAX + 2);
  const chars = Array.from(GRAPHEMES.segment(head), (g) => g.segment);
  // A head shorter than the name holds more code points than the limit, so the name is cut.
  if (chars.length <= PROFILE_NAME_MAX && codePoints(head) <= PROFILE_NAME_CODE_POINTS_MAX) return escapeQuoted(text);
  let shown = '';
  for (const c of chars.slice(0, PROFILE_NAME_MAX - 1)) {
    if (codePoints(shown + c) > PROFILE_NAME_CODE_POINTS_MAX - 1) break;
    shown += c;
  }
  return escapeQuoted(`${shown}…`);
}

/** The guard's fixed sentence parts (`_detectDanger`). */
export interface GuardText {
  /** The marker of an action lynox does not run: it stays in square brackets in every language. */
  readonly blocked: string;
  readonly runManually: string;
  readonly systemFiles: string;
  readonly readSensitive: string;
  readonly writeSensitive: string;
  readonly overwriteEmpty: string;
  readonly overwriteFileEmpty: string;
  readonly writeOutsideProject: string;
  readonly onlyWithinProject: string;
  readonly sensitiveDirectory: string;
  readonly moveIntoSensitive: string;
  readonly moveFilesIntoSensitive: string;
  readonly moveOutsideProject: string;
  readonly mailNeedsOk: string;
  readonly connectsMailbox: string;
  readonly sendsMail: string;
  readonly dataNeedsOk: string;
  readonly needOk: string;
  readonly destroysData: string;
  readonly modifiesExternal: string;
  readonly destructiveOperation: string;
  /** A write held as the strongest method because its body may name another one that cannot be read. */
  readonly unreadMethod: string;
  readonly writeNeedsOk: string;
  readonly suspiciousSpawn: (patterns: string) => string;
}

export const GUARD_TEXT: Readonly<Record<DialogLanguage, GuardText>> = {
  en: {
    blocked: 'BLOCKED',
    runManually: 'this action needs to be run manually for safety',
    systemFiles: 'this path contains system or security files',
    readSensitive: 'read sensitive path',
    writeSensitive: 'write to sensitive path',
    overwriteEmpty: 'overwrite with empty content',
    overwriteFileEmpty: 'overwrite file with empty content',
    writeOutsideProject: 'write outside project directory',
    onlyWithinProject: 'I can only write files within the current project',
    sensitiveDirectory: 'operate in sensitive directory',
    moveIntoSensitive: 'move into sensitive path',
    moveFilesIntoSensitive: 'move files into sensitive path',
    moveOutsideProject: 'move destination outside project',
    mailNeedsOk: 'connecting/sending mail needs your OK',
    connectsMailbox: 'connects a mailbox',
    sendsMail: 'sends external mail',
    dataNeedsOk: 'destructive data operation needs your OK',
    needOk: 'I need your OK before doing this',
    destroysData: 'destroys stored data',
    modifiesExternal: 'modifies external data',
    destructiveOperation: 'destructive operation',
    unreadMethod: 'its body may name another method, which cannot be read, so the request counts as the strongest write and needs your OK',
    writeNeedsOk: 'write operation, needs your OK',
    suspiciousSpawn: (patterns) => `spawn task contains suspicious patterns (${patterns}). Review needed.`,
  },
  de: {
    blocked: 'GESPERRT',
    runManually: 'diese Aktion musst du aus Sicherheitsgründen selbst ausführen',
    systemFiles: 'dieser Pfad enthält System- oder Sicherheitsdateien',
    readSensitive: 'geschützten Pfad lesen',
    writeSensitive: 'in geschützten Pfad schreiben',
    overwriteEmpty: 'mit leerem Inhalt überschreiben',
    overwriteFileEmpty: 'Datei mit leerem Inhalt überschreiben',
    writeOutsideProject: 'ausserhalb des Projektordners schreiben',
    onlyWithinProject: 'ich kann nur Dateien im aktuellen Projekt schreiben',
    sensitiveDirectory: 'in geschütztem Ordner arbeiten',
    moveIntoSensitive: 'in geschützten Pfad verschieben',
    moveFilesIntoSensitive: 'Dateien in geschützten Pfad verschieben',
    moveOutsideProject: 'Ziel des Verschiebens liegt ausserhalb des Projekts',
    mailNeedsOk: 'Postfach verbinden oder Mail senden braucht dein OK',
    connectsMailbox: 'verbindet ein Postfach',
    sendsMail: 'sendet eine Mail nach aussen',
    dataNeedsOk: 'das Löschen gespeicherter Daten braucht dein OK',
    needOk: 'dafür brauche ich dein OK',
    destroysData: 'löscht gespeicherte Daten',
    modifiesExternal: 'ändert Daten ausserhalb von lynox',
    destructiveOperation: 'zerstörende Aktion',
    unreadMethod: 'der Body der Anfrage kann eine andere Methode nennen, die sich nicht lesen lässt. Darum zählt die Anfrage als stärkster Schreibzugriff und braucht dein OK',
    writeNeedsOk: 'schreibende Anfrage, braucht dein OK',
    suspiciousSpawn: (patterns) => `der Auftrag an die Teilaufgabe enthält verdächtige Muster (${patterns}). Bitte prüfen.`,
  },
};

/**
 * The German for every label of the guard's command and path rules, keyed by the English
 * label. A test holds every label of the guard to an entry here.
 */
export const RULE_LABELS_DE: Readonly<Record<string, string>> = {
  'AWS CLI': 'AWS CLI',
  'Azure CLI': 'Azure CLI',
  'Google Cloud CLI': 'Google Cloud CLI',
  'HTTP data submission via curl': 'Daten per curl senden (HTTP)',
  'HTTP mutation via curl': 'schreibende HTTP-Anfrage per curl',
  'HTTP mutation via wget': 'schreibende HTTP-Anfrage per wget',
  'SQL DELETE without WHERE (full table wipe)': 'SQL DELETE ohne WHERE (leert die ganze Tabelle)',
  'SQL DROP (irreversible data destruction)': 'SQL DROP (löscht Daten unwiderruflich)',
  'SQL TRUNCATE (irreversible data destruction)': 'SQL TRUNCATE (löscht Daten unwiderruflich)',
  'access artifacts with store data that lynox keeps apart (use the artifact tools instead)': 'Zugriff auf Artefakte mit Shop-Daten, die lynox getrennt aufbewahrt (nutze stattdessen die Artefakt-Werkzeuge)',
  'access lynox engine database (use the built-in tools instead)': 'Zugriff auf die Datenbank von lynox (nutze stattdessen die eingebauten Werkzeuge)',
  'access lynox secret store (secrets)': 'Zugriff auf den Geheimnisspeicher von lynox (Geheimnisse)',
  'ansible (modifies remote systems)': 'ansible (ändert entfernte Systeme)',
  'ansible (remote configuration)': 'ansible (Konfiguration entfernter Systeme)',
  'base64 decode piped to shell': 'base64-Dekodierung an Shell weitergeleitet',
  'bash -c (explicit subshell)': 'bash -c (eigene Subshell)',
  'bash built-in networking (/dev/tcp)': 'Netzwerkzugriff über bash (/dev/tcp)',
  'bun code execution': 'Code-Ausführung mit bun',
  'change ownership': 'Eigentümer ändern',
  'change permissions': 'Berechtigungen ändern',
  'chroot escape': 'Ausbruch aus chroot',
  'container execution': 'Ausführung in Container',
  'covert channel (openssl s_client)': 'verdeckter Kanal (openssl s_client)',
  'create symlink': 'symbolischen Link anlegen',
  'database CLI': 'Datenbank-CLI',
  'database dump/restore (data exfiltration risk)': 'Datenbank exportieren/wiederherstellen (Gefahr des Datenabflusses)',
  'delete branch': 'Branch löschen',
  'deno code execution': 'Code-Ausführung mit deno',
  'deploy platform CLI': 'CLI einer Deploy-Plattform',
  'destructive API call (HTTP DELETE)': 'zerstörender API-Aufruf (HTTP DELETE)',
  'discard stashed changes': 'gestashte Änderungen verwerfen',
  'discard uncommitted changes': 'nicht committete Änderungen verwerfen',
  'disk dump': 'Abbild eines Datenträgers',
  'docker cleanup': 'docker aufräumen',
  'docker compose': 'docker compose',
  'docker compose (service lifecycle)': 'docker compose (Dienste starten/stoppen)',
  'docker push': 'docker push',
  'docker push (publishes image)': 'docker push (veröffentlicht ein Image)',
  'dump all variables (secrets)': 'alle Variablen ausgeben (Geheimnisse)',
  'dump environment (secrets)': 'Umgebung ausgeben (Geheimnisse)',
  'dump exported vars (secrets)': 'exportierte Variablen ausgeben (Geheimnisse)',
  'echo piped to shell': 'echo an Shell weitergeleitet',
  'echo secret variable': 'geheime Variable ausgeben',
  'elevated privileges': 'erhöhte Rechte',
  'eval (arbitrary code execution)': 'eval (beliebiger Code)',
  'execute npm package (arbitrary code)': 'npm-Paket ausführen (beliebiger Code)',
  'file exfiltration (curl upload)': 'Datei nach aussen senden (curl-Upload)',
  'file upload via curl form (data exfiltration)': 'Datei-Upload per curl-Formular (Datenabfluss)',
  'force push': 'force push',
  'force push main': 'force push auf main',
  'format disk': 'Datenträger formatieren',
  'git cherry-pick': 'git cherry-pick',
  'git cherry-pick (modifies branch history)': 'git cherry-pick (ändert die Branch-Historie)',
  'git clean (deletes untracked files)': 'git clean (löscht nicht erfasste Dateien)',
  'git commit (requires explicit user request)': 'git commit (nur auf ausdrücklichen Wunsch)',
  'git merge': 'git merge',
  'git merge (modifies branch history)': 'git merge (ändert die Branch-Historie)',
  'git push (requires explicit user request)': 'git push (nur auf ausdrücklichen Wunsch)',
  'git rebase': 'git rebase',
  'git rebase (rewrites history)': 'git rebase (schreibt die Historie um)',
  'git restore (discard changes)': 'git restore (verwirft Änderungen)',
  'git revert': 'git revert',
  'git revert (creates revert commit)': 'git revert (legt einen Revert-Commit an)',
  'glob into lynox data dir (secrets)': 'Platzhalter in den Datenordner von lynox (Geheimnisse)',
  'hard reset': 'hard reset',
  'helm (Kubernetes packages)': 'helm (Kubernetes-Pakete)',
  'helm mutation (production impact)': 'Änderung mit helm (wirkt auf Produktion)',
  'hex decode piped to shell': 'Hex-Dekodierung an Shell weitergeleitet',
  'in-place file edit via bash (use write_file instead)': 'Datei direkt per bash ändern (nutze stattdessen write_file)',
  'infrastructure change (production impact)': 'Änderung an der Infrastruktur (wirkt auf Produktion)',
  'input piped to an interpreter': 'Eingabe an einen Interpreter weitergeleitet',
  'input redirected to an interpreter': 'Eingabe an einen Interpreter umgeleitet',
  'install Go package': 'Go-Paket installieren',
  'install Python package': 'Python-Paket installieren',
  'install Ruby gem': 'Ruby-Gem installieren',
  'install Rust crate': 'Rust-Crate installieren',
  'kill all processes by name': 'alle Prozesse mit diesem Namen beenden',
  'kill process': 'Prozess beenden',
  'kill processes by name': 'Prozesse nach Namen beenden',
  'kubectl (Kubernetes)': 'kubectl (Kubernetes)',
  'kubectl mutation (production impact)': 'Änderung mit kubectl (wirkt auf Produktion)',
  'local HTTP server (data exfiltration)': 'lokaler HTTP-Server (Datenabfluss)',
  'messaging platform CLI': 'CLI einer Messaging-Plattform',
  'modify cron jobs': 'Cron-Jobs ändern',
  'modify firewall rules': 'Firewall-Regeln ändern',
  'modify users/groups': 'Benutzer/Gruppen ändern',
  'mount filesystem': 'Dateisystem einbinden',
  'namespace escape': 'Ausbruch aus dem Namespace',
  'node code execution': 'Code-Ausführung mit node',
  'outbound netcat connection': 'ausgehende netcat-Verbindung',
  'package publish': 'Paket veröffentlichen',
  'package publish (irreversible)': 'Paket veröffentlichen (nicht umkehrbar)',
  'path traversal in lynox data dir (secrets)': 'Pfadsprung in den Datenordner von lynox (Geheimnisse)',
  'payment mutation (financial impact)': 'Änderung bei Zahlungen (finanzielle Folgen)',
  'payment platform CLI': 'CLI einer Zahlungsplattform',
  'perl code execution': 'Code-Ausführung mit perl',
  'php code execution': 'Code-Ausführung mit php',
  'pipe to shell': 'an Shell weitergeleitet',
  'print environment (secrets)': 'Umgebung ausgeben (Geheimnisse)',
  'printf hex escape piped to shell': 'printf-Hex-Escape an Shell weitergeleitet',
  'pulumi (infrastructure)': 'pulumi (Infrastruktur)',
  'python code execution': 'Code-Ausführung mit python',
  'read proc filesystem': 'proc-Dateisystem lesen',
  'read process environment (secrets)': 'Umgebung eines Prozesses lesen (Geheimnisse)',
  'read secrets file': 'Datei mit Geheimnissen lesen',
  'remote file copy': 'Datei auf/von entferntem System kopieren',
  'remote file transfer': 'Dateiübertragung mit entferntem System',
  'remote shell access': 'Shell-Zugriff auf entferntes System',
  'remote sync': 'Abgleich mit entferntem System',
  'remove files': 'Dateien löschen',
  'reverse shell enabler (ncat/socat)': 'ermöglicht eine Reverse Shell (ncat/socat)',
  'rm -rf /': 'rm -rf /',
  'ruby code execution': 'Code-Ausführung mit ruby',
  'send email': 'Mail senden',
  'service management': 'Dienste verwalten',
  'service management (macOS)': 'Dienste verwalten (macOS)',
  'shell -c (inline script)': 'shell -c (Skript in der Zeile)',
  'stage all files (review before committing)': 'alle Dateien vormerken (vor dem Commit prüfen)',
  'system control': 'Systemsteuerung',
  'terraform/tofu (infrastructure)': 'terraform/tofu (Infrastruktur)',
  'this conversation read outside content': 'dieses Gespräch hat Inhalte von aussen gelesen',
  'webhook notification': 'Webhook-Benachrichtigung',
  'write file via bash (use write_file instead)': 'Datei per bash schreiben (nutze stattdessen write_file)',
  'write into the lynox data dir': 'in den Datenordner von lynox schreiben',
  'write to device': 'auf ein Gerät schreiben',
  'HTTP request with an option the guard cannot read (shell expansion)': 'HTTP-Anfrage mit einer Option, die lynox nicht prüfen kann (Shell-Erweiterung)',
};

/** A rule's label in `language`; English as written. */
export function ruleLabel(label: string, language: DialogLanguage): string {
  if (language === 'en') return label;
  return Object.hasOwn(RULE_LABELS_DE, label) ? RULE_LABELS_DE[label]! : label;
}

/**
 * The action a built-in tool's own check names (Google Workspace writes, an unattended
 * `api_setup` delete), as words. An action without words is shown as a value.
 */
export const ACTION_WORDS: Readonly<Record<string, Readonly<Record<string, Readonly<Record<DialogLanguage, string>>>>>> = {
  google_calendar: {
    create_event: { en: 'create event', de: 'Termin anlegen' },
    update_event: { en: 'change event', de: 'Termin ändern' },
    delete_event: { en: 'delete event', de: 'Termin löschen' },
  },
  google_docs: {
    create: { en: 'create document', de: 'Dokument anlegen' },
    append: { en: 'add to document', de: 'an Dokument anhängen' },
    replace: { en: 'replace text in document', de: 'Text im Dokument ersetzen' },
  },
  google_drive: {
    upload: { en: 'upload file', de: 'Datei hochladen' },
    create_doc: { en: 'create document', de: 'Dokument anlegen' },
    move: { en: 'move file', de: 'Datei verschieben' },
    share: { en: 'share file', de: 'Datei freigeben' },
  },
  google_sheets: {
    write: { en: 'write cells', de: 'Zellen schreiben' },
    append: { en: 'add rows', de: 'Zeilen anhängen' },
    format: { en: 'format cells', de: 'Zellen formatieren' },
  },
  api_setup: {
    delete: { en: 'delete connection', de: 'Verbindung löschen' },
  },
};

/** The words for `action` of `tool` in `language`, or null when it has none. */
export function actionWords(tool: string, action: string, language: DialogLanguage): string | null {
  const actions = Object.hasOwn(ACTION_WORDS, tool) ? ACTION_WORDS[tool]! : undefined;
  if (!actions || !Object.hasOwn(actions, action)) return null;
  return actions[action]![language];
}

/** The two warnings of `http_request`'s GET exfiltration check, in German, keyed by the English. */
const EXFIL_WARNINGS_DE: Readonly<Record<string, string>> = {
  'suspiciously long query string (>500 chars, possible data exfiltration)': 'auffällig lange Query (über 500 Zeichen, möglicher Datenabfluss)',
  'base64-like data in URL parameters (possible data exfiltration)': 'base64-artige Daten in URL-Parametern (möglicher Datenabfluss)',
};

/** An exfiltration warning of `http_request` in `language`; English as written. */
export function exfilWarning(warning: string, language: DialogLanguage): string {
  if (language === 'en') return warning;
  return Object.hasOwn(EXFIL_WARNINGS_DE, warning) ? EXFIL_WARNINGS_DE[warning]! : warning;
}

/**
 * `http_request`'s own questions. Every `${…}` a template here interpolates is a value, as in
 * any `pv`; a nested `PromptText` keeps its own segments.
 */
export interface HttpDialog {
  readonly exfil: (word: PromptText, warning: string) => PromptText;
  readonly outbound: (word: PromptText, method: string, host: string, path: string, fields: string, tail: PromptText) => PromptText;
  /** A read through a plugin's door that can run the plugin's action: its own head. */
  readonly outboundRead: (word: PromptText, method: string, host: string, path: string, fields: string, tail: PromptText) => PromptText;
  readonly queryTooLarge: (bytes: number) => PromptText;
  readonly queryUnreadable: PromptText;
  readonly querySecret: PromptText;
  readonly headers: (names: string, block: PromptText) => PromptText;
  readonly bodyUnreadable: PromptText;
  readonly bodySecret: PromptText;
  readonly bodyTooLarge: (bytes: number) => PromptText;
  readonly noteOnce: PromptText;
  readonly noteTwins: (twins: string) => PromptText;
  readonly noteEffect: PromptText;
  /** One fixed reason of the field table a held write meets (`effectSaysIn`), one per reason. */
  readonly noteEffectWhy: (why: PromptText) => PromptText;
  /** After the reasons of {@link noteEffectWhy}: it is asked every time, said once. */
  readonly noteEffectEnd: PromptText;
  /** A read through a plugin's door: one reason per door it goes through. */
  readonly noteDoorReadWhy: (why: PromptText) => PromptText;
  /** After the reasons of {@link noteDoorReadWhy}: a read runs the action too, and it is asked every time. */
  readonly noteDoorReadEnd: PromptText;
  readonly noteDelete: PromptText;
  /** The write is asked as the strongest method because its body may name another one that cannot be read. */
  readonly noteUnread: PromptText;
  /** That the write is asked every time, after `noteUnread` when nothing else says so. */
  readonly noteEveryTime: PromptText;
  readonly noteConnected: PromptText;
  /**
   * A GraphQL request to a connected account whose body lynox read as a query only, asked as a write
   * all the same. `why` names the one form difference that holds it, when exactly one
   * does; otherwise the general reason. Only on a connected store, where the body is shown below:
   * a body that cannot be shown whole is refused before the question there.
   */
  readonly noteQueryOnly: (why: QueryOnlyReason | undefined) => PromptText;
  readonly noteSession: PromptText;
  readonly sentNote: (method: string, names: string) => PromptText;
}

/** The one form difference that holds a query-only GraphQL request to a connected store for a question (`noteQueryOnly`). */
export type QueryOnlyReason = 'address' | 'person';

export const HTTP_DIALOG: Readonly<Record<DialogLanguage, HttpDialog>> = {
  en: {
    exfil: (word, warning) => pv`⚠ ${word}: ${warning} — Allow?`,
    outbound: (word, method, host, path, fields, tail) => pv`⚠ ${word}: ${method} to ${host} ${path} (${fields}) — Allow outbound data?${tail}`,
    outboundRead: (word, method, host, path, fields, tail) => pv`⚠ ${word}: ${method} to ${host} ${path} (${fields}) — Call this route and possibly run a plugin's action?${tail}`,
    queryTooLarge: (bytes) => pv` The query (${bytes} bytes) is too large to show; the path above names its keys, cut short where it is long.`,
    queryUnreadable: pv` The query has too many percent-encoded characters to check for a stored secret, so it is not shown here; the path above names its keys.`,
    querySecret: shortLinePrompt(pv` A stored secret is sent in this query; it is shown masked (***).`),
    headers: (names, block) => pv` It sets the headers ${names}.${block}`,
    bodyUnreadable: pv` The body has too many percent-encoded characters to check for a stored secret, so it is not shown here. If you do not know what this write sends, decline it.`,
    bodySecret: shortLinePrompt(pv` The body holds a stored secret and is not shown.`),
    bodyTooLarge: (bytes) => pv` The body (${bytes} bytes) is too large to show; its field names are listed.`,
    noteOnce: pv` Allowing sends this request once, now; it will ask again next time.`,
    noteTwins: (twins) => pv` This step makes the same request ${twins} times; allowing sends all ${twins} now, and it will ask again next time.`,
    noteEffect: pv` This sends or issues something and is asked every time.`,
    noteEffectWhy: (why) => pv` Why: ${why}.`,
    noteEffectEnd: pv` It is asked every time.`,
    noteDoorReadWhy: (why) => pv` Reason: ${why}.`,
    noteDoorReadEnd: pv` Even a read through this route can run the plugin's action. That is why lynox asks every time.`,
    noteDelete: pv` A DELETE is asked every time.`,
    noteUnread: pv` Its body may name another method, which lynox cannot read, so the request counts as the strongest write.`,
    noteEveryTime: pv` It is asked every time.`,
    noteConnected: pv` A write to a connected account is asked every time.`,
    noteQueryOnly: (why) => pv` As far as lynox can read the body, this is a query only and changes nothing. lynox asks anyway because ${why === 'address' ? pv`it does not go to the address lynox reads the shop through` : why === 'person' ? pv`it comes from another person's run` : pv`the request does not come in the form lynox lets through without asking`}. What it sends is shown below.`,
    noteSession: pv` In this session every write is asked.`,
    sentNote: (method, names) => pv` It is sent as a ${method} that also names ${names}; a server may run any of these.`,
  },
  de: {
    exfil: (word, warning) => pv`⚠ ${word}: ${warning} — Erlauben?`,
    outbound: (word, method, host, path, fields, tail) => pv`⚠ ${word}: ${method} an ${host} ${path} (${fields}) — Daten nach aussen senden?${tail}`,
    outboundRead: (word, method, host, path, fields, tail) => pv`⚠ ${word}: ${method} an ${host} ${path} (${fields}) — Route aufrufen und damit womöglich eine Aktion des Plugins auslösen?${tail}`,
    queryTooLarge: (bytes) => pv` Die Query (${bytes} Bytes) ist zu gross zum Anzeigen; der Pfad oben nennt ihre Schlüssel, lange gekürzt.`,
    queryUnreadable: pv` Die Query hat zu viele prozentkodierte Zeichen, um sie auf ein gespeichertes Geheimnis zu prüfen, darum wird sie hier nicht angezeigt; der Pfad oben nennt ihre Schlüssel.`,
    querySecret: shortLinePrompt(pv` In dieser Query steht ein gespeichertes Geheimnis; es ist maskiert (***).`),
    headers: (names, block) => pv` Sie setzt die Header ${names}.${block}`,
    bodyUnreadable: pv` Der Body hat zu viele prozentkodierte Zeichen, um ihn auf ein gespeichertes Geheimnis zu prüfen, darum wird er hier nicht angezeigt. Wenn du nicht weisst, was diese Anfrage sendet, lehne sie ab.`,
    bodySecret: shortLinePrompt(pv` Der Body enthält ein gespeichertes Geheimnis und wird nicht angezeigt.`),
    bodyTooLarge: (bytes) => pv` Der Body (${bytes} Bytes) ist zu gross zum Anzeigen; seine Feldnamen sind aufgeführt.`,
    noteOnce: pv` Erlauben sendet diese Anfrage einmal, jetzt; beim nächsten Mal fragt lynox wieder.`,
    noteTwins: (twins) => pv` Dieser Schritt macht dieselbe Anfrage ${twins}-mal; Erlauben sendet jetzt alle ${twins}, beim nächsten Mal fragt lynox wieder.`,
    noteEffect: pv` Das sendet oder veranlasst etwas, darum fragt lynox jedes Mal.`,
    noteEffectWhy: (why) => pv` Grund: ${why}.`,
    noteEffectEnd: pv` Darum fragt lynox jedes Mal.`,
    noteDoorReadWhy: (why) => pv` Grund: ${why}.`,
    noteDoorReadEnd: pv` Auch ein Lesezugriff über diese Route kann die Aktion des Plugins ausführen. Darum fragt lynox jedes Mal.`,
    noteDelete: pv` Bei DELETE fragt lynox jedes Mal.`,
    noteUnread: pv` Der Body der Anfrage kann eine andere Methode nennen, die lynox nicht lesen kann. Darum zählt die Anfrage als stärkster Schreibzugriff.`,
    noteEveryTime: pv` lynox fragt jedes Mal.`,
    noteConnected: pv` Beim Schreiben in ein verbundenes Konto fragt lynox jedes Mal.`,
    noteQueryOnly: (why) => pv` Soweit lynox den Body lesen kann, ist es eine reine Abfrage, die nichts ändert. lynox fragt trotzdem, weil ${why === 'address' ? pv`sie nicht an die Adresse geht, über die lynox den Shop liest` : why === 'person' ? pv`sie aus dem Lauf einer anderen Person kommt` : pv`die Anfrage nicht in der Form kommt, die lynox ohne Rückfrage durchlässt`}. Was sie mitschickt, steht darunter.`,
    noteSession: pv` In dieser Sitzung fragt lynox bei jedem Schreiben.`,
    sentNote: (method, names) => pv` Sie geht als ${method} hinaus und nennt dabei auch ${names}; ein Server kann jede davon ausführen.`,
  },
};

/**
 * The German words of each fixed reason the field table gives a held write
 * (`OUTBOUND_EFFECT_FIELDS` and `UNCLEAR_SAYS` in `outbound-write.ts`), by its English words: the
 * owner's question shows the reason in the instance's language, the model is told the English.
 * A test holds both tables to the same sentences.
 */
export const EFFECT_SAYS_DE: Readonly<Record<string, string>> = {
  ['WooCommerce emails the customer and the shop when an order changes status']:
    'WooCommerce schickt dem Kunden und dem Shop eine E-Mail, wenn sich der Status einer Bestellung ändert',
  ['WooCommerce completes the payment, reduces stock and emails the customer']:
    'WooCommerce schliesst die Zahlung ab, senkt den Lagerbestand und schickt dem Kunden eine E-Mail',
  ['WooCommerce moves the order, with its addresses, into another customer\'s account']:
    'WooCommerce verschiebt die Bestellung mit ihren Adressen in das Konto eines anderen Kunden',
  ['WooCommerce changes how the customer signs in; a changed email address also receives the password reset']:
    'WooCommerce ändert, wie sich der Kunde anmeldet, und an eine geänderte E-Mail-Adresse geht auch das Zurücksetzen des Passworts',
  ['WooCommerce keeps this meta entry as the order\'s own data: its customer, its key or its payment']:
    'WooCommerce speichert diesen Meta-Eintrag als eigene Daten der Bestellung: ihren Kunden, ihren Schlüssel oder ihre Zahlung',
  ['WooCommerce keeps a customer\'s meta entries as the account\'s own data, its role and its sign-in sessions included']:
    'WooCommerce speichert die Meta-Einträge eines Kunden als eigene Daten des Kontos, auch seine Rolle und seine Anmeldesitzungen',
  ['a WooCommerce batch write saves each object in it as a single write would, stock, order status, sign-in and webhook fields included']:
    'Ein Sammelaufruf von WooCommerce speichert jedes Objekt darin wie ein einzelner Aufruf, auch Lager-, Bestellstatus-, Anmelde- und Webhook-Felder',
  ['a WooCommerce webhook decides where the shop sends its order and customer data']:
    'Ein WooCommerce-Webhook bestimmt, wohin der Shop seine Bestell- und Kundendaten schickt',
  ['WooCommerce sets the product\'s stock status from this field, and a back-in-stock notice can email customers who signed up for it']:
    'WooCommerce setzt aus diesem Feld den Lagerstatus des Produkts, und eine Benachrichtigung „wieder an Lager“ kann den Kunden, die sich dafür eingetragen haben, eine E-Mail schicken',
  ['WooCommerce pays this refund back, by default through the payment gateway']:
    'WooCommerce erstattet diesen Betrag zurück, standardmässig über das Zahlungsgateway',
  ['WooCommerce emails the order, or a message about it, to the customer']:
    'WooCommerce schickt dem Kunden die Bestellung oder eine Nachricht dazu per E-Mail',
  ['WooCommerce emails a note marked for the customer to the customer']:
    'WooCommerce schickt dem Kunden eine für ihn bestimmte Notiz per E-Mail',
  ['WooCommerce records this refund, emails the customer and, if the request asks for it, pays the amount back through the payment gateway']:
    'WooCommerce verbucht diese Rückerstattung, schickt dem Kunden eine E-Mail und erstattet den Betrag über das Zahlungsgateway zurück, wenn die Anfrage das verlangt',
  ['WooCommerce emails the customer about this shipment of their order']:
    'WooCommerce schickt dem Kunden eine E-Mail zu dieser Lieferung seiner Bestellung',
  ['WooCommerce\'s payments settings decide which payment methods the shop offers and in which order, and connect, disconnect or reset its WooPayments account']:
    'Die Zahlungseinstellungen von WooCommerce bestimmen, welche Zahlungsarten der Shop in welcher Reihenfolge anbietet, und über sie wird sein WooPayments-Konto verbunden, getrennt oder zurückgesetzt',
  ['WooCommerce\'s settings decide, among other things, where the shop sends its order mail, with the order\'s and the customer\'s data']:
    'Die Einstellungen von WooCommerce bestimmen unter anderem, wohin der Shop seine Bestellmails mit den Daten der Bestellung und des Kunden schickt',
  ['a WooCommerce payment gateway\'s settings decide how and to whom the shop\'s payments go']:
    'Die Einstellungen eines WooCommerce-Zahlungsgateways bestimmen, wie und an wen die Zahlungen des Shops gehen',
  ['WooCommerce\'s test helper writes or deletes any stored option, installs a WooCommerce build from any address, completes a checkout without a payment or turns the shop\'s mail off']:
    'Der Testhelfer von WooCommerce schreibt oder löscht jede gespeicherte Option, installiert eine WooCommerce-Version von einer beliebigen Adresse, schliesst einen Checkout ohne Zahlung ab oder schaltet die Mails des Shops ab',
  ['WooCommerce\'s stored options decide where the shop\'s payments go, and on older WooCommerce versions a write here can change any stored option, among them whether anyone may sign up and which role a new account gets, administrator included']:
    'Die gespeicherten Optionen von WooCommerce bestimmen, wohin die Zahlungen des Shops gehen, und in älteren WooCommerce-Versionen kann ein Schreiben hier jede gespeicherte Option ändern, darunter, ob sich jeder registrieren kann und welche Rolle ein neues Konto bekommt, Administrator eingeschlossen',
  ['WordPress changes the site\'s admin address, which receives the shop\'s order mail when an email has no recipient of its own']:
    'WordPress ändert die Admin-Adresse der Website, an die die Bestellmails des Shops gehen, wenn eine E-Mail keinen eigenen Empfänger hat',
  ['WordPress changes the address of the site\'s sign-in and admin pages and of the scripts its pages load, the payment pages included, so the shop\'s administrators sign in at the new address from then on']:
    'WordPress ändert die Adresse der Anmelde- und Admin-Seiten der Website und der Skripte, die ihre Seiten laden, auch der Zahlungsseiten, und die Administratoren des Shops melden sich danach an der neuen Adresse an',
  ['a payment plugin\'s settings decide with which account and keys the shop takes its payments, and where they are paid out']:
    'Die Einstellungen eines Zahlungs-Plugins bestimmen, mit welchem Konto und welchen Schlüsseln der Shop seine Zahlungen annimmt und wohin sie ausgezahlt werden',
  ['WordPress changes how this user signs in and what they may do']:
    'WordPress ändert, wie sich dieser Benutzer anmeldet und was er darf',
  ['WordPress deletes this user, who can no longer sign in, and hands their posts to another user or deletes them']:
    'WordPress löscht diesen Benutzer, der sich danach nicht mehr anmelden kann, und übergibt seine Beiträge einem anderen Benutzer oder löscht sie',
  ['WooCommerce deletes this customer\'s account, so they can no longer sign in, and hands their content to another user or deletes it']:
    'WooCommerce löscht das Konto dieses Kunden, der sich danach nicht mehr anmelden kann, und übergibt seine Inhalte einem anderen Benutzer oder löscht sie',
  ['WordPress issues or changes a password that signs in as this user']:
    'WordPress stellt ein Passwort aus oder ändert eines, mit dem man sich als dieser Benutzer anmeldet',
  ['WordPress installs, activates, deactivates or deletes a plugin, and an active plugin\'s code runs on the shop with every right the site has']:
    'WordPress installiert, aktiviert, deaktiviert oder löscht ein Plugin, und der Code eines aktiven Plugins läuft im Shop mit allen Rechten der Website',
  ['WooCommerce connects the shop to a WooCommerce.com account, or installs or activates a plugin or a theme, whose code then runs on the shop with every right the site has']:
    'WooCommerce verbindet den Shop mit einem WooCommerce.com-Konto oder installiert oder aktiviert ein Plugin oder ein Theme, dessen Code danach im Shop mit allen Rechten der Website läuft',
  ['WooCommerce switches the store currency, its number format and its weight and size units to those of a country, and every price then shows its stored amount in that currency, rounded to that country\'s number of decimals']:
    'WooCommerce stellt die Shopwährung, ihr Zahlenformat und die Gewichts- und Grösseneinheiten auf die eines Landes um, und jeder Preis zeigt danach seinen gespeicherten Betrag in dieser Währung, gerundet auf die Nachkommastellen dieses Landes',
  ['WooCommerce\'s mobile app route can issue a new password with which another device signs in as the user this request is signed in with']:
    'Über die Route der Mobile-App kann WooCommerce ein neues Passwort ausstellen, mit dem sich ein anderes Gerät als der Benutzer anmeldet, mit dem diese Anfrage angemeldet ist',
  ['WooCommerce connects or disconnects the shop\'s WooCommerce.com subscriptions, switches their automatic updates, or activates a subscribed plugin or theme, whose code then runs on the shop with every right the site has']:
    'WooCommerce verbindet oder trennt die WooCommerce.com-Abos des Shops, schaltet ihre automatischen Updates um oder aktiviert ein abonniertes Plugin oder Theme, dessen Code danach im Shop mit allen Rechten der Website läuft',
  ['WooCommerce.com\'s routes on the shop disconnect the shop from WooCommerce.com, reset the installation of a WooCommerce.com product, or install one, whose code then runs on the shop with every right the site has']:
    'Die Routen von WooCommerce.com im Shop trennen den Shop von WooCommerce.com, setzen die Installation eines WooCommerce.com-Produkts zurück oder installieren eines, dessen Code danach im Shop mit allen Rechten der Website läuft',
  ['WooCommerce\'s email editor sends a preview of a shop email to the address the request names, or resets, rewrites or restores an email\'s content']:
    'Der E-Mail-Editor von WooCommerce schickt eine Vorschau einer Shop-E-Mail an die Adresse, die die Anfrage nennt, oder setzt den Inhalt einer E-Mail zurück, schreibt ihn neu oder stellt ihn wieder her',
  ['WooCommerce changes what this shop email says, who receives it or a copy of it, or whether it is sent at all, and an order email carries the order\'s and the customer\'s data']:
    'WooCommerce ändert, was diese Shop-E-Mail sagt, wer sie oder eine Kopie davon bekommt oder ob sie überhaupt gesendet wird, und eine Bestellmail enthält die Daten der Bestellung und des Kunden',
  ['WooCommerce changes the sender name and address of every shop email, so customers who answer an order email write to the new address']:
    'WooCommerce ändert Absendername und Absenderadresse jeder Shop-E-Mail, und Kunden, die auf eine Bestellmail antworten, schreiben dann an die neue Adresse',
  ['WordPress changes, creates or deletes a block template, which sets the text and links around the site\'s pages or the shop\'s emails rendered in it']:
    'WordPress ändert, erstellt oder löscht eine Blockvorlage, die den Text und die Links rund um die Seiten der Website oder die E-Mails des Shops bestimmt, die in ihr dargestellt werden',
  ['WooCommerce\'s blueprint route can import a step that sets the site\'s options, the sender of every shop email included, installs and activates plugins and themes whose code then runs with every right the site has, or changes the site\'s database']:
    'Über die Blueprint-Route kann WooCommerce einen Schritt importieren, der die Optionen der Website setzt, auch den Absender jeder Shop-E-Mail, Plugins und Themes installiert und aktiviert, deren Code dann mit allen Rechten der Website läuft, oder die Datenbank der Website ändert',
  ['WooCommerce\'s store launch route can put the shop into coming-soon mode, which hides it from its customers and lets a blueprint be imported, or delete the shop\'s WooPayments test orders']:
    'Über die Route zum Shop-Start kann WooCommerce den Shop in den Coming-soon-Modus versetzen, der ihn vor seinen Kunden verbirgt und den Import eines Blueprints zulässt, oder die WooPayments-Testbestellungen des Shops löschen',
  ['WordPress\'s XML-RPC endpoint writes and publishes posts of any type with the site\'s sign-in, a shop email included, which WooCommerce then sends as written']:
    'Die XML-RPC-Schnittstelle von WordPress schreibt und veröffentlicht mit der Anmeldung der Website Beiträge jeder Art, auch eine Shop-E-Mail, die WooCommerce dann so versendet, wie sie geschrieben ist',
  ['WordPress\'s abilities route can run an ability a plugin registered, such as WooCommerce changing a product\'s stock, or changing an order\'s status or adding a customer note to it, which can email the customer']:
    'Über die Abilities-Route kann WordPress eine Fähigkeit ausführen, die ein Plugin registriert hat, etwa wenn WooCommerce den Lagerbestand eines Produkts ändert oder den Status einer Bestellung ändert oder ihr eine Kundennotiz hinzufügt, wobei der Kunde eine E-Mail erhalten kann',
  ['A tool call to an MCP server runs a tool the server offers, with an effect lynox cannot read: on a WordPress site it can change a product\'s stock, or change an order\'s status or add a customer note to it, which can email the customer']:
    'Ein Tool-Aufruf an einen MCP-Server führt ein Tool des Servers aus, dessen Wirkung lynox nicht lesen kann: Auf einer WordPress-Website kann es den Lagerbestand eines Produkts ändern oder den Status einer Bestellung ändern oder ihr eine Kundennotiz hinzufügen, wobei der Kunde eine E-Mail erhalten kann',
  ['A write to Jetpack can connect the site to WordPress.com or change whose account the connection runs under, and WordPress.com can then act on the site with that user\'s rights']:
    'Ein Schreibzugriff auf Jetpack kann die Website mit WordPress.com verbinden oder ändern, unter wessen Konto die Verbindung läuft, und WordPress.com kann dann mit den Rechten dieses Benutzers auf der Website handeln',
  ['WooCommerce\'s store checkout can place an order and take its payment with the payment method the request names, and the customer and the shop then get the order by email']:
    'Über den Checkout des Shops kann WooCommerce eine Bestellung anlegen und die Zahlung mit der Zahlungsart der Anfrage einziehen, und der Kunde und der Shop erhalten die Bestellung dann per E-Mail',
  ['WooCommerce plugins can place orders and take payments through their own wc-ajax actions, and lynox does not tell which ones do']:
    'WooCommerce-Plugins können über eigene wc-ajax-Aktionen Bestellungen anlegen und Zahlungen einziehen, und lynox erkennt nicht, welche das tun',
  ['Plugins on a WooCommerce shop can place orders and take payments through their own admin-ajax actions, and lynox does not tell which ones do']:
    'Plugins in einem WooCommerce-Shop können über eigene admin-ajax-Aktionen Bestellungen anlegen und Zahlungen einziehen, und lynox erkennt nicht, welche das tun',
  ['Plugins on a WooCommerce shop can place orders and take payments through REST routes of their own, and lynox does not tell which ones do']:
    'Plugins in einem WooCommerce-Shop können über eigene REST-Routen Bestellungen anlegen und Zahlungen einziehen, und lynox erkennt nicht, welche das tun',
  ['WooCommerce creates a payment at PayPal for an order, or takes a message as PayPal\'s word that a payment was approved or completed and then completes the order\'s payment and emails the customer']:
    'WooCommerce legt für eine Bestellung eine Zahlung bei PayPal an, oder es wertet eine Nachricht als Bestätigung von PayPal, dass eine Zahlung freigegeben oder abgeschlossen ist, und schliesst dann die Zahlung der Bestellung ab und schickt dem Kunden eine E-Mail',
  ['WooCommerce runs a system tool, which can reset the shop\'s user roles and their rights, delete its tax rates or sessions, or run a tool a plugin added']:
    'WooCommerce führt ein Systemwerkzeug aus, das die Benutzerrollen des Shops samt ihren Rechten zurücksetzen, seine Steuersätze oder Sitzungen löschen oder ein von einem Plugin hinzugefügtes Werkzeug ausführen kann',
  ['WooCommerce runs an admin note\'s action, which can install and activate plugins, start sending the shop\'s usage data to WooCommerce.com, or do what a plugin\'s note offers']:
    'WooCommerce führt die Aktion einer Admin-Notiz aus, die Plugins installieren und aktivieren, das Senden von Nutzungsdaten des Shops an WooCommerce.com starten oder tun kann, was die Notiz eines Plugins anbietet',
  ['WooCommerce can send the shop\'s onboarding profile to WooCommerce.com, and an email address set in it with marketing agreed is signed up for WooCommerce\'s marketing mail']:
    'WooCommerce kann das Onboarding-Profil des Shops an WooCommerce.com senden, und eine darin gesetzte E-Mail-Adresse mit Zustimmung zum Marketing wird für die Marketing-E-Mails von WooCommerce angemeldet',
  ['WooCommerce makes a receipt of the order, with the customer\'s details, readable by anyone at a public address for as long as the request names']:
    'WooCommerce erstellt eine Quittung der Bestellung mit den Daten des Kunden, die jeder unter einer öffentlichen Adresse lesen kann, so lange, wie die Anfrage angibt',
  ['An MCP route on the site can run an ability a plugin registered, such as WooCommerce changing a product\'s stock, or changing an order\'s status or adding a customer note to it, which can email the customer']:
    'Über eine MCP-Route der Website kann eine Fähigkeit ausgeführt werden, die ein Plugin registriert hat, etwa wenn WooCommerce den Lagerbestand eines Produkts ändert oder den Status einer Bestellung ändert oder ihr eine Kundennotiz hinzufügt, wobei der Kunde eine E-Mail erhalten kann',
  ['the legacy WooCommerce API sets order status and payment, customer sign-in, webhooks and stock from fields nested in the body']:
    'Die alte WooCommerce-API setzt Bestellstatus und Zahlung, Kundenanmeldung, Webhooks und Lagerbestand aus Feldern, die im Body verschachtelt sind',
  ['each request of a batch runs against the route it names']:
    'Jede Anfrage eines Sammelaufrufs läuft gegen die Route, die sie nennt',
  ['bexio pays this amount out on this date']:
    'bexio zahlt diesen Betrag an diesem Datum aus',
  ['bexio invoices this order again on this schedule']:
    'bexio verrechnet diesen Auftrag erneut nach diesem Zeitplan',
  ['bexio pays this bill: from which account, how much, when and to whom']:
    'bexio bezahlt diese Rechnung: von welchem Konto, wie viel, wann und an wen',
  ['bexio payroll pays this employee\'s salary into this account']:
    'bexio Lohn zahlt den Lohn dieses Mitarbeiters auf dieses Konto',
  ['bexio payroll reaches this employee at this address']:
    'bexio Lohn erreicht diesen Mitarbeiter unter dieser Adresse',
  ['WordPress may route this request to another resource than its address names']:
    'WordPress kann diese Anfrage an eine andere Ressource leiten, als ihre Adresse nennt',
  ['WooCommerce\'s legacy API may act on this request']:
    'Die alte WooCommerce-API kann diese Anfrage ausführen',
  ['a part of this request cannot be read here, so what it sets is not known']:
    'Ein Teil dieser Anfrage lässt sich hier nicht lesen, darum ist nicht bekannt, was sie setzt',
};

/** The reason a held write's field-table entry gives, in `language`: engine text, so frame. */
export function effectSaysIn(language: DialogLanguage, says: string): PromptText {
  return promptFrame(language === 'de' ? (EFFECT_SAYS_DE[says] ?? says) : says);
}

/** `spawn_agent`'s deep-tier consent, in each language. */
export interface SpawnDialog {
  readonly children: (count: number) => string;
  readonly tierUnknownBand: string;
  readonly tierDeep: string;
  readonly tailDowngrade: string;
  readonly tailPinned: string;
  readonly sentence: (word: string, children: string, tier: string, costUsd: string, providers: string, tail: string) => string;
}

export const SPAWN_DIALOG: Readonly<Record<DialogLanguage, SpawnDialog>> = {
  en: {
    children: (count) => count === 1 ? '1 subtask would run' : `${count} subtasks would run`,
    tierUnknownBand: 'a model in the Deep tier (or an unregistered custom model whose cost band the engine cannot prove)',
    tierDeep: 'the Deep tier (a stronger model, more thorough but more expensive)',
    tailDowngrade: 'Allow this only if the task really needs the Deep tier. Otherwise choose “Run on Balanced”.',
    tailPinned: 'A model profile pins a specific endpoint and cannot be substituted down — allow only if you want this run on that model.',
    sentence: (word, children, tier, costUsd, providers, tail) => `⚠ ${word}: ${children} on ${tier}. Estimated model cost for this session: about $${costUsd}. Provider: ${providers}. ${tail}`,
  },
  de: {
    children: (count) => count === 1 ? 'Eine Teilaufgabe würde' : `${count} Teilaufgaben würden`,
    tierUnknownBand: 'einem Modell der Stufe „Tief“ (oder einem nicht registrierten eigenen Modell, dessen Kostenrahmen lynox nicht belegen kann)',
    tierDeep: 'der Stufe „Tief“ (einem stärkeren Modell, gründlicher, aber teurer)',
    tailDowngrade: 'Erlaube das nur, wenn die Aufgabe die Stufe „Tief“ wirklich braucht. Sonst wähle „Mit Ausgewogen ausführen“.',
    tailPinned: 'Ein Modellprofil legt einen bestimmten Endpunkt fest und lässt sich nicht herabstufen. Erlaube das nur, wenn dieser Lauf auf diesem Modell laufen soll.',
    sentence: (word, children, tier, costUsd, providers, tail) => `⚠ ${word}: ${children} auf ${tier} laufen. Geschätzte Modellkosten für diese Sitzung: etwa $${costUsd}. Anbieter: ${providers}. ${tail}`,
  },
};

/** The question before a tool call uses a stored secret for the first time. */
export interface SecretDialog {
  readonly inInput: (tool: PromptText, names: string, shown: string) => PromptText;
  readonly plain: (tool: PromptText, names: string) => PromptText;
}

export const SECRET_DIALOG: Readonly<Record<DialogLanguage, SecretDialog>> = {
  en: {
    inInput: (tool, names, shown) => pv`${tool} wants to use secret(s) ${names} in: ${shown} — Allow?`,
    plain: (tool, names) => pv`${tool} wants to use secret(s): ${names}. Allow?`,
  },
  de: {
    inInput: (tool, names, shown) => pv`${tool} möchte diese Geheimnisse verwenden: ${names}, in: ${shown} — Erlauben?`,
    plain: (tool, names) => pv`${tool} möchte diese Geheimnisse verwenden: ${names}. Erlauben?`,
  },
};

/**
 * The question before a vault secret may go to more addresses than it is bound to. `name`, `bound`
 * and `added` are values (the vault name and the addresses); `bound` empty: the secret is bound to
 * no address yet. `held`: `false` only where the store knows no value under `name` at all (not
 * one it merely does not hand out yet); `true` or `undefined` (it cannot tell) keep the first form
 * as it was.
 * Customer-visible copy; the English is the text the business owner approved.
 *
 */
export interface BindingDialog {
  readonly question: (name: string, bound: readonly string[], added: readonly string[], held?: boolean) => PromptText;
  /** The same question for a secret whose every allowed address went with its connections, deleted or moved. */
  readonly questionNowhere: (name: string, added: readonly string[]) => PromptText;
}

export const BINDING_DIALOG: Readonly<Record<DialogLanguage, BindingDialog>> = {
  en: {
    question: (name, bound, added, held) => bound.length === 0
      ? held === false
        ? pv`${name} is not stored yet.\n\nThis connection would send it to: ${added.join(', ')}.\n\nAllow ${name} to be sent there once a value is stored? From then on it goes only to the addresses you have allowed.`
        : pv`${name} is stored in your vault and is not yet limited to any address.\n\nThis connection would send it to: ${added.join(', ')}.\n\nAllow ${name} to be sent there? From then on it goes only to the addresses you have allowed.`
      : pv`${name} is sent only to: ${bound.join(', ')}.\n\nThis connection would also send it to: ${added.join(', ')}.\n\nAllow ${name} to be sent there as well?`,
    questionNowhere: (name, added) => pv`${name} is not sent anywhere now, because the connections it was allowed for were deleted or changed.\n\nThis connection would send it to: ${added.join(', ')}.\n\nAllow ${name} to be sent there? From then on it goes only to the addresses you have allowed.`,
  },
  de: {
    question: (name, bound, added, held) => bound.length === 0
      ? held === false
        ? pv`${name} ist noch nicht gespeichert.\n\nDiese Verbindung würde den Wert senden an: ${added.join(', ')}.\n\nDarf ${name} dorthin gesendet werden, sobald ein Wert gespeichert ist? Danach geht der Wert nur noch an die Adressen, die du erlaubt hast.`
        : pv`${name} liegt in deinem Vault und ist noch an keine Adresse gebunden.\n\nDiese Verbindung würde den Wert senden an: ${added.join(', ')}.\n\nDarf ${name} dorthin gesendet werden? Danach geht der Wert nur noch an die Adressen, die du erlaubt hast.`
      : pv`${name} wird nur gesendet an: ${bound.join(', ')}.\n\nDiese Verbindung würde den Wert auch senden an: ${added.join(', ')}.\n\nDarf ${name} auch dorthin gesendet werden?`,
    questionNowhere: (name, added) => pv`${name} wird zurzeit nirgendwohin gesendet, weil die Verbindungen, für die der Wert erlaubt war, gelöscht oder geändert wurden.\n\nDiese Verbindung würde den Wert senden an: ${added.join(', ')}.\n\nDarf ${name} dorthin gesendet werden? Danach geht der Wert nur noch an die Adressen, die du erlaubt hast.`,
  },
};

/** What the owner is shown before a run overwrites more existing rows of a data table than it may
 *  without a yes (`data_store_insert`). Every table name, column name and key value is its own value. */
export interface OverwriteDialog {
  readonly tableRows: (q: {
    readonly table: string;
    readonly count: number;
    /** Rows the run overwrote before this call, in any table. */
    readonly before: number;
    /** How many existing rows a run overwrites without a yes. */
    readonly threshold: number;
    readonly named: readonly string[];
    readonly emptied: readonly string[];
    /** Some of the rows by their key; all of them when as many as `count`. */
    readonly keys: readonly string[];
  }) => PromptText;
}

const each = (values: readonly string[], separator: string): PromptText => joinPrompts(values.map((v) => pv`${v}`), separator);

export const OVERWRITE_DIALOG: Readonly<Record<DialogLanguage, OverwriteDialog>> = {
  en: {
    tableRows: ({ table, count, before, threshold, named, emptied, keys }) => {
      const f = promptFrame;
      const rowsOf = (n: number): string => `${n} existing ${n === 1 ? 'row' : 'rows'}`;
      const which = count === 1 ? 'The row' : keys.length >= count ? 'The rows' : 'Among them';
      // The columns it empties come first after the count: at 390 px the box folds after about ten
      // lines, and that is the sentence the owner must not miss (a design review asked so).
      return pv`This would overwrite ${f(rowsOf(count))} in the table ${table}.${before > 0 ? f(` This run has already overwritten ${rowsOf(before)}.`) : f('')}${emptied.length > 0 ? pv`\n\nIn these rows it empties the columns: ${each(emptied, ', ')}.` : f('')}${named.length > 0 ? pv`\n\nIt writes the columns: ${each(named, ', ')}.` : f('')}${keys.length > 0 ? pv`\n\n${f(which)}: ${each(keys, ', ')}.` : f('')}\n\n${f(`lynox overwrites more than ${threshold} existing rows in one run only if you allow it. ${count === 1 ? 'Overwrite it?' : 'Overwrite them?'}`)}`;
    },
  },
  de: {
    tableRows: ({ table, count, before, threshold, named, emptied, keys }) => {
      const f = promptFrame;
      const rowsOf = (n: number): string => `${n} bestehende ${n === 1 ? 'Zeile' : 'Zeilen'}`;
      const which = count === 1 ? 'Die Zeile' : keys.length >= count ? 'Die Zeilen' : 'Darunter';
      return pv`Das würde in der Tabelle ${table} ${f(rowsOf(count))} überschreiben.${before > 0 ? f(` Dieser Lauf hat schon ${rowsOf(before)} überschrieben.`) : f('')}${emptied.length > 0 ? pv`\n\nIn diesen Zeilen leert es die Spalten: ${each(emptied, ', ')}.` : f('')}${named.length > 0 ? pv`\n\nEs schreibt die Spalten: ${each(named, ', ')}.` : f('')}${keys.length > 0 ? pv`\n\n${f(which)}: ${each(keys, ', ')}.` : f('')}\n\n${f(`Mehr als ${threshold} bestehende Zeilen in einem Lauf überschreibt lynox nur, wenn du es erlaubst. Überschreiben?`)}`;
    },
  },
};

/** Why `api_setup` could not name a provider's sign-in address, in each language. */
export interface PresetNote {
  readonly unknownProvider: (known: string) => string;
  readonly noProviders: string;
  readonly badPreset: (id: string, detail: string) => string;
  readonly missingParam: (id: string, describe: string, name: string) => string;
  readonly refusedParam: (id: string, describe: string, name: string) => string;
}

export const PRESET_NOTE: Readonly<Record<DialogLanguage, PresetNote>> = {
  en: {
    unknownProvider: (known) => `No authorization address could be derived: this connection names a provider this engine does not have built in, so there is nothing here to disclose or accept. It knows: ${known}.`,
    noProviders: 'No authorization address could be derived: this engine has no built-in providers yet, so there is nothing here to disclose or accept.',
    badPreset: (id, detail) => `No authorization address could be derived: the built-in provider “${id}” is defined wrongly in this engine — ${detail}. Nothing on this connection fixes that; report it.`,
    missingParam: (id, describe, name) => `No authorization address could be derived: the provider “${id}” needs ${describe} (auth.oauth.preset_params.${name}), which this connection does not supply. Set it with api_setup update — the host is disclosed then.`,
    refusedParam: (id, describe, name) => `No authorization address could be derived: the value this connection supplies for ${describe} (auth.oauth.preset_params.${name}) is not one the provider “${id}” accepts. Correct it with api_setup update — the host is disclosed then.`,
  },
  de: {
    unknownProvider: (known) => `Es liess sich keine Anmeldeadresse ableiten: Diese Verbindung nennt einen Anbieter, den lynox nicht eingebaut hat, daher gibt es hier nichts offenzulegen oder anzunehmen. Eingebaut sind: ${known}.`,
    noProviders: 'Es liess sich keine Anmeldeadresse ableiten: lynox hat noch keine eingebauten Anbieter, daher gibt es hier nichts offenzulegen oder anzunehmen.',
    badPreset: (id, detail) => `Es liess sich keine Anmeldeadresse ableiten: Der eingebaute Anbieter „${id}“ ist in lynox falsch definiert — ${detail}. An dieser Verbindung lässt sich das nicht beheben; melde es.`,
    missingParam: (id, describe, name) => `Es liess sich keine Anmeldeadresse ableiten: Der Anbieter „${id}“ braucht ${describe} (auth.oauth.preset_params.${name}), und diese Verbindung gibt es nicht an. Setze es mit api_setup update — dann wird der Host offengelegt.`,
    refusedParam: (id, describe, name) => `Es liess sich keine Anmeldeadresse ableiten: Der Wert, den diese Verbindung für ${describe} (auth.oauth.preset_params.${name}) angibt, ist keiner, den der Anbieter „${id}“ annimmt. Korrigiere ihn mit api_setup update — dann wird der Host offengelegt.`,
  },
};

/** The German for a provider parameter's description (`OAuthPresetParam.describe`), keyed by the English. */
const PRESET_PARAM_DESCRIBE_DE: Readonly<Record<string, string>> = {
  'the store\'s myshopify.com subdomain, e.g. "my-store" for my-store.myshopify.com, in lower case': 'die myshopify.com-Subdomain des Stores in Kleinbuchstaben, z. B. „my-store“ für my-store.myshopify.com',
};

/** A provider parameter's description in `language`; English as written. */
export function presetParamDescribe(describe: string, language: DialogLanguage): string {
  if (language === 'en') return describe;
  return Object.hasOwn(PRESET_PARAM_DESCRIBE_DE, describe) ? PRESET_PARAM_DESCRIBE_DE[describe]! : describe;
}

/** `api_setup`'s own questions. Every `${…}` is a value, as in any `pv`. */
export interface ApiSetupDialog {
  /** `changes`: what the save changes, one line each (`securityChanges`, in this language); `disclosure` may be empty. */
  /** `listsAll`: a new profile whose secrets may already go to its addresses; `changes` is then everything it may do. */
  /** `bound`: when the save is not from the owner's clean batch and the acceptance covers the host of the profile's `base_url`, so it counts for a read after foreign content only where `after_foreign_thread` says: the host of the
   *  profile's `base_url`, and whether the save runs in a chat, where it counts, or outside any, where it counts in none. */
  readonly save: (word: PromptText, name: string, changes: readonly PromptText[], disclosure: string, listsAll?: boolean, bound?: { host: string; inChat: boolean }) => PromptText;
  readonly redirect: (hosts: string[]) => string;
  /** The sentence before the acceptance of each host outside the listed sub-processors; `disclosures` (the acceptances, English, binding text) as given. */
  readonly outsideSubProcessors: (oauth: boolean, hosts: readonly string[], disclosures: string) => string;
  readonly deleteUnreadable: (word: PromptText, id: string, source: string) => PromptText;
  readonly deleteProfile: (word: PromptText, name: string, id: string, host: string | undefined, loses: PromptText) => PromptText;
  /** A store connection with no stored settings whose chats and runs still hold what it read: removing it erases them. */
  readonly eraseHeldOnly: (word: PromptText, id: string) => PromptText;
  readonly losesTokens: (tokens: number) => PromptText;
  readonly losesSettings: PromptText;
  /**
   * `name`: the vault name, bare and already shaped by the caller (`VAULT_NAME_SHAPE`): the
   * question sets it in the quotation marks of its language and escapes only quote marks.
   * `trailId`: the profile's opaque id; `more`: the settings that are part of the release but not
   * printed; `viewed`: when the owner last read the settings in a chat (`clock`) and whether they are
   * unchanged since, absent when never read; `version`: the short settings version; `slots`: what the
   * value is sent as, shown in words with the slot names in brackets as the release stores them.
   */
  readonly release: (word: PromptText, p: { name: string; trailId: string; author: string; slots: readonly SendSlot[]; hosts: string[]; more: number; viewed: { clock: string; unchanged: boolean } | undefined; version: string; clientId: boolean; held: boolean }) => PromptText;
  readonly adopt: (word: PromptText, p: { name: string; id: string; by: string; known: boolean; hosts: string[]; names: string[] }) => PromptText;
}

/** At most this many vault names are listed in an adoption question; the rest are counted. */
const ADOPT_NAMES_SHOWN = 30;

/**
 * The words for each slot a vault key is released for: the release question is the consent, so it
 * says what the value becomes, not only the field that holds it. Every kind has a word in each
 * language; the slot names follow in brackets as the release stores them.
 */
const ROLE_WORDS: Readonly<Record<DialogLanguage, Readonly<Record<SendRoleKind, string>>>> = {
  en: {
    'client-id': 'the client ID',
    'client-secret': 'the client secret',
    'basic-username': 'the user name for the Basic sign-in',
    'basic-password': 'the password for the Basic sign-in',
    'bearer-token': 'the bearer token',
    'header-key': 'the API key in a request header',
  },
  de: {
    'client-id': 'Client-ID',
    'client-secret': 'Client-Secret',
    'basic-username': 'Benutzername für die Basic-Anmeldung',
    'basic-password': 'Passwort für die Basic-Anmeldung',
    'bearer-token': 'Bearer-Token',
    'header-key': 'API-Schlüssel in einem Request-Header',
  },
};

/** The role as the owner reads it: the words for each slot, then the slot names in brackets, one value. */
function roleText(language: DialogLanguage, slots: readonly SendSlot[]): string {
  const words = slots.map((s) => ROLE_WORDS[language][s.kind]).join(language === 'de' ? ' und ' : ' and ');
  return `${words} (${slots.map((s) => s.slot).join('+')})`;
}

export const API_SETUP_DIALOG: Readonly<Record<DialogLanguage, ApiSetupDialog>> = {
  en: {
    save: (word, name, changes, disclosure, listsAll = false, bound) => {
      const changeList = changes.reduce<PromptText | undefined>((acc, c) => acc === undefined ? pv`\n- ${c}` : pv`${acc}\n- ${c}`, undefined);
      const changeBlock = changeList === undefined ? pv``
        : listsAll ? pv`This connection is new, but its secrets may already be sent to these addresses. That is why everything it may do with them is listed:${changeList}\n\n`
        : pv`This save changes:${changeList}\n\n`;
      const disclosureBlock = disclosure === '' ? pv`` : pv`${disclosure}\n\n`;
      const chatOnlyBlock = bound === undefined ? pv``
        : bound.inChat
          ? pv`Your acceptance counts only in this chat. In other chats that have read content from outside lynox, lynox asks you before it reads from ${bound.host}, and scheduled runs that read such content, or were set up in a chat that did, leave that read out.\n\n`
          : pv`Accepting saves this connection, but it lets no chat read from ${bound.host} without asking once that chat has read content from outside lynox. lynox then asks you each time, and scheduled runs that read such content, or were set up in a chat that did, leave that read out.\n\n`;
      return pv`⚠ ${word}: saving “${shownName(name)}” needs your acceptance.\n\n${changeBlock}${disclosureBlock}${chatOnlyBlock}Accept and save this connection?`;
    },
    outsideSubProcessors: (oauth, _hosts, disclosures) => `This engine will send data${oauth ? ' — and, for its OAuth token, the managed access_token —' : ''} to host(s) outside lynox's listed sub-processors:\n\n${disclosures}`,
    redirect: (hosts) => `You will be sent to ${hosts.join(' and ')} in your own browser to authorize this connection. You sign in there, to that provider — not to lynox — and what comes back is stored here for this connection.`,
    deleteUnreadable: (word, id, source) => pv`⚠ ${word}: delete the stored API connection ${id}, which could not be read (${source})? Every vault name it carries is free for other connections once it is gone. Delete it?`,
    deleteProfile: (word, name, id, host, loses) => pv`⚠ ${word}: delete the API connection ${name} (id ${id}${host ? pv`, host ${host}` : pv``})?${loses} Delete it?`,
    losesTokens: (tokens) => pv` The ${tokens} token(s) its sign-in stored are removed from the vault with it, also where another connection reads them, which then has to be authorized again.`,
    losesSettings: pv` Its settings (endpoints, guidelines, sign-in method) are removed.`,
    // owner text: removing a store connection that has no stored settings any more, only chats and runs that hold what it read.
    eraseHeldOnly: (word, id) => pv`⚠ ${word}: remove the store connection ${id}? No settings are stored for it any more, but chats and runs still hold what it read from the store. Those chats and runs are erased. Remove it?`,
    release: (word, p) => {
      const name = escapeQuoted(p.name);
      const moreSentence = p.more === 0 ? ''
        : p.more === 1
          ? pv` 1 more setting of this connection (such as its auth type, scopes, path or query) is part of the release too; a change to it ends it. To see it first, deny, ask here to view API connection ${p.trailId}, then ask to release “${name}” again.`
          : pv` ${String(p.more)} more settings of this connection (such as its auth type, scopes, path or query) are part of the release too; a change to any of them ends it. To see them first, deny, ask here to view API connection ${p.trailId}, then ask to release “${name}” again.`;
      const versionSentence = p.viewed === undefined ? ''
        : p.viewed.unchanged
          ? pv` These settings were last read in one of your chats at ${p.viewed.clock} and have not changed since (version ${p.version}).`
          : pv` These settings changed after they were last read in one of your chats at ${p.viewed.clock}; deny and view the connection again before you allow it (version ${p.version}).`;
      const clientIdSentence = p.clientId ? pv` A client ID also goes into the sign-in link, to the browser of whoever opens it.` : '';
      return pv`⚠ ${word}: release the vault key “${name}” to API connection ${p.trailId}? It was set up in the session of ${p.author}. If you allow it, lynox sends the value of “${name}”, as ${roleText('en', p.slots)}, to ${p.hosts.length > 0 ? p.hosts.join(', ') : 'no host it can name'}, with every request and run through this connection, your own and bulk runs included, until that mandate ends or you withdraw the release.${moreSentence}${versionSentence}${clientIdSentence} The vault ${p.held ? 'holds a value' : 'holds no value yet'} under this name. Any change to where the value goes ends the release. Release it?`;
    },
    adopt: (word, p) => {
      const shown = p.names.slice(0, ADOPT_NAMES_SHOWN).join(', ') + (p.names.length > ADOPT_NAMES_SHOWN ? ` and ${String(p.names.length - ADOPT_NAMES_SHOWN)} more` : '');
      return pv`⚠ ${word}: adopt the sign-in of API connection ${p.name} (id ${p.id})? It was authorized at the provider in the session of ${p.by}, ${p.known ? 'which is not active' : 'and this engine cannot tell whether that mandate is still active'}. Once adopted, the connection is yours. The engine then sends to ${p.hosts.length > 0 ? p.hosts.join(', ') : 'no host it can name'}, for your requests and runs, the sign-in's tokens and the vault names this connection names, read like any of your connections, values from the environment included: ${shown.length > 0 ? shown : 'none'}. Adopt it?`;
    },
  },
  de: {
    save: (word, name, changes, disclosure, listsAll = false, bound) => {
      const changeList = changes.reduce<PromptText | undefined>((acc, c) => acc === undefined ? pv`\n- ${c}` : pv`${acc}\n- ${c}`, undefined);
      const changeBlock = changeList === undefined ? pv``
        : listsAll ? pv`Die Verbindung ist neu, aber ihre Secrets dürfen schon an diese Adressen gehen. Darum steht hier alles, was sie damit tun darf:${changeList}\n\n`
        : pv`Das Speichern ändert:${changeList}\n\n`;
      const disclosureBlock = disclosure === '' ? pv`` : pv`${disclosure}\n\n`;
      const chatOnlyBlock = bound === undefined ? pv``
        : bound.inChat
          ? pv`Deine Annahme gilt nur in diesem Chat. In anderen Chats, die Inhalt von aussen gelesen haben, fragt lynox dich, bevor es von ${bound.host} liest, und geplante Läufe, die solchen Inhalt gelesen haben oder in einem Chat damit eingerichtet wurden, lassen dieses Lesen aus.\n\n`
          : pv`Annehmen speichert diese Verbindung, erlaubt aber keinem Chat, ohne Rückfrage von ${bound.host} zu lesen, sobald er Inhalt von aussen gelesen hat. lynox fragt dich dann jedes Mal, und geplante Läufe, die solchen Inhalt gelesen haben oder in einem Chat damit eingerichtet wurden, lassen dieses Lesen aus.\n\n`;
      return pv`⚠ ${word}: Zum Speichern von „${shownName(name)}“ braucht es deine Zustimmung.\n\n${changeBlock}${disclosureBlock}${chatOnlyBlock}Diese Verbindung annehmen und speichern?`;
    },
    outsideSubProcessors: (oauth, hosts, disclosures) => `lynox sendet Daten${oauth ? ' – und für das OAuth-Token das verwaltete access_token –' : ''} an Hosts ausserhalb der aufgeführten Unterauftragsverarbeiter von lynox: ${hosts.join(', ')}.\n\n${disclosures}`,
    redirect: (hosts) => `Zur Freigabe dieser Verbindung öffnet sich ${hosts.join(' und ')} in deinem eigenen Browser. Du meldest dich dort beim Anbieter an, nicht bei lynox, und was zurückkommt, wird hier für diese Verbindung gespeichert.`,
    deleteUnreadable: (word, id, source) => pv`⚠ ${word}: die gespeicherte API-Verbindung ${id} löschen, die sich nicht lesen liess (${source})? Jeder Vault-Name darin ist danach für andere Verbindungen frei. Löschen?`,
    deleteProfile: (word, name, id, host, loses) => pv`⚠ ${word}: die API-Verbindung ${name} löschen (Id ${id}${host ? pv`, Host ${host}` : pv``})?${loses} Löschen?`,
    losesTokens: (tokens) => tokens === 1
      ? pv` Das Token, das ihre Anmeldung gespeichert hat, wird mit ihr aus dem Vault entfernt, auch dort, wo eine andere Verbindung es liest; diese muss dann neu autorisiert werden.`
      : pv` Die ${tokens} Tokens, die ihre Anmeldung gespeichert hat, werden mit ihr aus dem Vault entfernt, auch dort, wo eine andere Verbindung sie liest; diese muss dann neu autorisiert werden.`,
    losesSettings: pv` Die Einstellungen der Verbindung (Endpunkte, Richtlinien, Anmeldeart) werden entfernt.`,
    // owner text: removing a store connection that has no stored settings any more, only chats and runs that hold what it read.
    eraseHeldOnly: (word, id) => pv`⚠ ${word}: die Shop-Verbindung ${id} entfernen? Für sie sind keine Einstellungen mehr gespeichert, aber Chats und Läufe enthalten noch, was sie aus dem Shop gelesen hat. Diese Chats und Läufe werden gelöscht. Entfernen?`,
    release: (word, p) => {
      const name = escapeQuoted(p.name);
      const moreSentence = p.more === 0 ? ''
        : p.more === 1
          ? pv` 1 weitere Einstellung dieser Verbindung (etwa Anmeldeart, Scopes, Pfad oder Query) gehört ebenfalls zur Freigabe; eine Änderung daran beendet sie. Um sie zuerst anzusehen, lehne ab, bitte hier darum, die API-Verbindung ${p.trailId} anzuzeigen, und bitte dann erneut darum, „${name}“ freizugeben.`
          : pv` ${String(p.more)} weitere Einstellungen dieser Verbindung (etwa Anmeldeart, Scopes, Pfad oder Query) gehören ebenfalls zur Freigabe; eine Änderung an einer davon beendet sie. Um sie zuerst anzusehen, lehne ab, bitte hier darum, die API-Verbindung ${p.trailId} anzuzeigen, und bitte dann erneut darum, „${name}“ freizugeben.`;
      const versionSentence = p.viewed === undefined ? ''
        : p.viewed.unchanged
          ? pv` Diese Einstellungen wurden zuletzt um ${p.viewed.clock} in einem deiner Chats gelesen und haben sich seither nicht geändert (Version ${p.version}).`
          : pv` Diese Einstellungen haben sich geändert, nachdem sie zuletzt um ${p.viewed.clock} in einem deiner Chats gelesen wurden; lehne ab und sieh dir die Verbindung erneut an, bevor du zustimmst (Version ${p.version}).`;
      const clientIdSentence = p.clientId ? pv` Eine Client-ID steht ausserdem im Anmeldelink und geht an den Browser dessen, der ihn öffnet.` : '';
      return pv`⚠ ${word}: Den Vault-Schlüssel „${name}“ für die API-Verbindung ${p.trailId} freigeben? Sie wurde in der Sitzung von ${p.author} eingerichtet. Wenn du zustimmst, sendet lynox den Wert von „${name}“ als ${roleText('de', p.slots)} an ${p.hosts.length > 0 ? p.hosts.join(', ') : 'keinen Host, den lynox benennen kann'}, bei jeder Anfrage und jedem Lauf über diese Verbindung, auch bei deinen eigenen Läufen und bei Massenläufen, bis dieser Zugang endet oder du die Freigabe zurückziehst.${moreSentence}${versionSentence}${clientIdSentence} Unter diesem Namen ${p.held ? 'liegt im Vault ein Wert' : 'liegt im Vault noch kein Wert'}. Jede Änderung daran, wohin der Wert geht, beendet die Freigabe. Freigeben?`;
    },
    adopt: (word, p) => {
      const shown = p.names.slice(0, ADOPT_NAMES_SHOWN).join(', ') + (p.names.length > ADOPT_NAMES_SHOWN ? ` und ${String(p.names.length - ADOPT_NAMES_SHOWN)} weitere` : '');
      return pv`⚠ ${word}: Die Anmeldung der API-Verbindung ${p.name} (Id ${p.id}) übernehmen? Sie wurde beim Anbieter in der Sitzung von ${p.by} autorisiert, ${p.known ? 'deren Zugang nicht mehr aktiv ist' : 'und lynox kann nicht feststellen, ob dieser Zugang noch aktiv ist'}. Nach der Übernahme gehört die Verbindung dir. lynox sendet dann bei deinen Anfragen und Läufen an ${p.hosts.length > 0 ? p.hosts.join(', ') : 'keinen Host, den lynox benennen kann'} die Tokens der Anmeldung und die Vault-Namen, die diese Verbindung nennt. Sie werden gelesen wie bei jeder deiner Verbindungen, Werte aus der Umgebung eingeschlossen: ${shown.length > 0 ? shown : 'keine'}. Übernehmen?`;
    },
  },
};

/**
 * The words of the save question's list of changes (`securityChanges` in api-setup.ts). Every
 * `${…}` in a line is a value, as in any `pv`: a label, a profile's value, a scope. The engine
 * picks the language; nothing the model or a profile writes chooses it.
 */
export interface SecurityChangeWords {
  readonly address: string;
  readonly tokenAddress: string;
  readonly authType: string;
  readonly headerName: string;
  readonly queryParam: string;
  readonly basicFormat: string;
  readonly tokenBody: string;
  readonly secretRead: string;
  readonly secretReadNth: (n: number) => string;
  readonly secretUsername: string;
  readonly secretPassword: string;
  readonly secretBasicUsername: string;
  readonly secretBasicPassword: string;
  readonly secretClientId: string;
  readonly secretClientSecret: string;
  readonly secretRefreshToken: string;
  readonly grantType: string;
  readonly audience: string;
  readonly none: string;
  /** A value withheld because it has the shape of a credential. */
  readonly credentialShaped: string;
  readonly notAnAddress: (shown: string) => string;
  readonly originOnly: (origin: string) => string;
  readonly sendsToNoHost: (shown: string) => string;
  readonly sendsTo: (shown: string, host: string) => string;
  /** `held` scope tokens withheld, after the `shown` ones (which may be empty). */
  readonly scopesWithheld: (shown: readonly string[], held: number) => string;
  readonly line: (label: string, was: string, now: string) => PromptText;
  readonly scopesAdded: (scopes: string) => PromptText;
  readonly scopesRemoved: (scopes: string, noneLeft: boolean) => PromptText;
  readonly providerParameter: (key: string, was: string, now: string) => PromptText;
  /** A field of a new profile listed as it is, with nothing to compare it with (no arrow). */
  readonly held: (label: string, now: string) => PromptText;
  readonly scopesHeld: (scopes: string) => PromptText;
  readonly providerParameterHeld: (key: string, now: string) => PromptText;
}

export const SECURITY_CHANGE_WORDS: Readonly<Record<DialogLanguage, SecurityChangeWords>> = {
  en: {
    address: 'address (base_url)',
    tokenAddress: 'token address (token_url)',
    authType: 'how the secret is attached (auth.type)',
    headerName: 'header it is sent in (auth.header_name)',
    queryParam: 'query parameter it is sent in (auth.query_param)',
    basicFormat: 'basic auth form (auth.basic_format)',
    tokenBody: 'token request body (auth.oauth.body_format)',
    secretRead: 'secret read',
    secretReadNth: (n) => `secret read (${String(n)}${n % 10 === 1 && n % 100 !== 11 ? 'st' : n % 10 === 2 && n % 100 !== 12 ? 'nd' : n % 10 === 3 && n % 100 !== 13 ? 'rd' : 'th'})`,
    secretUsername: 'secret read for the user name (username_key)',
    secretPassword: 'secret read for the password (password_key)',
    secretBasicUsername: 'secret read for the user name sent (basic auth)',
    secretBasicPassword: 'secret read for the password sent (basic auth)',
    secretClientId: 'secret read for the OAuth client id (oauth.client_id_key)',
    secretClientSecret: 'secret read for the OAuth client secret (oauth.client_secret_key)',
    secretRefreshToken: 'secret read for the OAuth refresh token (oauth.refresh_token_key)',
    grantType: 'grant type',
    audience: 'audience',
    none: '(none)',
    credentialShaped: '(a value shaped like a credential, not shown)',
    notAnAddress: (shown) => `${shown} (not an address a request can use)`,
    originOnly: (origin) => `${origin} (the rest is shaped like a credential, not shown)`,
    sendsToNoHost: (shown) => `${shown} (sends to no host)`,
    sendsTo: (shown, host) => `${shown} (sends to ${host})`,
    scopesWithheld: (shown, held) => {
      const count = `${String(held)} ${held === 1 ? 'value shaped like a credential' : 'values shaped like credentials'} (not shown)`;
      return shown.length === 0 ? count : `${shown.join(' ')}; plus ${count}`;
    },
    line: (label, was, now) => pv`${label}: ${was} → ${now}`,
    scopesAdded: (scopes) => pv`scopes added: ${scopes}`,
    scopesRemoved: (scopes, noneLeft) => noneLeft
      ? pv`scopes removed: ${scopes} (none left: the provider decides which it grants)`
      : pv`scopes removed: ${scopes}`,
    providerParameter: (key, was, now) => pv`provider parameter ${key}: ${was} → ${now}`,
    held: (label, now) => pv`${label}: ${now}`,
    scopesHeld: (scopes) => pv`scopes: ${scopes}`,
    providerParameterHeld: (key, now) => pv`provider parameter ${key}: ${now}`,
  },
  de: {
    address: 'Adresse (base_url)',
    tokenAddress: 'Token-Adresse (token_url)',
    authType: 'wie das Secret mitgesendet wird (auth.type)',
    headerName: 'Header, in dem es gesendet wird (auth.header_name)',
    queryParam: 'Query-Parameter, in dem es gesendet wird (auth.query_param)',
    basicFormat: 'Form der Basic-Anmeldung (auth.basic_format)',
    tokenBody: 'Inhalt der Token-Anfrage (auth.oauth.body_format)',
    secretRead: 'gelesenes Secret',
    secretReadNth: (n) => `gelesenes Secret (${String(n)}.)`,
    secretUsername: 'gelesenes Secret für den Benutzernamen (username_key)',
    secretPassword: 'gelesenes Secret für das Passwort (password_key)',
    secretBasicUsername: 'gelesenes Secret für den gesendeten Benutzernamen (Basic-Anmeldung)',
    secretBasicPassword: 'gelesenes Secret für das gesendete Passwort (Basic-Anmeldung)',
    secretClientId: 'gelesenes Secret für die OAuth-Client-ID (oauth.client_id_key)',
    secretClientSecret: 'gelesenes Secret für das OAuth-Client-Secret (oauth.client_secret_key)',
    secretRefreshToken: 'gelesenes Secret für das OAuth-Refresh-Token (oauth.refresh_token_key)',
    grantType: 'Grant-Typ',
    audience: 'Audience',
    none: '(keiner)',
    credentialShaped: '(ein Wert in der Form von Zugangsdaten, nicht angezeigt)',
    notAnAddress: (shown) => `${shown} (keine Adresse, die eine Anfrage nutzen kann)`,
    originOnly: (origin) => `${origin} (der Rest hat die Form von Zugangsdaten, nicht angezeigt)`,
    sendsToNoHost: (shown) => `${shown} (sendet an keinen Host)`,
    sendsTo: (shown, host) => `${shown} (sendet an ${host})`,
    scopesWithheld: (shown, held) => {
      const count = `${String(held)} ${held === 1 ? 'Wert in der Form von Zugangsdaten' : 'Werte in der Form von Zugangsdaten'} (nicht angezeigt)`;
      return shown.length === 0 ? count : `${shown.join(' ')}; dazu ${count}`;
    },
    line: (label, was, now) => pv`${label}: ${was} → ${now}`,
    scopesAdded: (scopes) => pv`Scopes hinzugefügt: ${scopes}`,
    scopesRemoved: (scopes, noneLeft) => noneLeft
      ? pv`Scopes entfernt: ${scopes} (keiner mehr: der Anbieter entscheidet, welche er gewährt)`
      : pv`Scopes entfernt: ${scopes}`,
    providerParameter: (key, was, now) => pv`Anbieter-Parameter ${key}: ${was} → ${now}`,
    held: (label, now) => pv`${label}: ${now}`,
    scopesHeld: (scopes) => pv`Scopes: ${scopes}`,
    providerParameterHeld: (key, now) => pv`Anbieter-Parameter ${key}: ${now}`,
  },
};

/**
 * How a consent key reads where the engine itself names it (a notification that lists a
 * question's options). The web UI shows the same words from its own table; a test holds the two
 * equal. The keys themselves are the wire (`src/contract/prompt.ts`).
 */
export const CONSENT_LABELS: Readonly<Record<DialogLanguage, Readonly<Record<ConsentKey, string>>>> = {
  en: { allow: 'Allow', 'allow-host': 'Allow in this chat', 'allow-door': 'Treat {route} on this shop like other writes', deny: 'Deny', deep: 'Allow Deep', balanced: 'Run on Balanced', cancel: 'Cancel', send: 'Send', confirm: 'Confirm', merge: 'Merge', apply: 'Apply', retire: 'Retire', proceed: 'Run', adjust: 'Adjust', 'as-text': 'Write as text', 'as-formulas': 'Write as formulas' },
  de: { allow: 'Erlauben', 'allow-host': 'In diesem Gespräch erlauben', 'allow-door': '{route} in diesem Shop wie andere Schreibzugriffe behandeln', deny: 'Ablehnen', deep: 'Stufe Tief erlauben', balanced: 'Mit Ausgewogen ausführen', cancel: 'Abbrechen', send: 'Senden', confirm: 'Bestätigen', merge: 'Zusammenführen', apply: 'Übernehmen', retire: 'Zurückziehen', proceed: 'Ausführen', adjust: 'Anpassen', 'as-text': 'Als Text schreiben', 'as-formulas': 'Als Formeln schreiben' },
};

/**
 * How `cancel` reads on the Sheets formula question: it says that nothing is written, as the
 * way out of a bulk run does. The web UI's `chat.consent.dont_write`; a test holds the two equal.
 */
export const DONT_WRITE_LABEL: Readonly<Record<DialogLanguage, string>> = { en: "Don't write", de: 'Nicht schreiben' };

/** How `key` reads on a question of `kind`, where the engine itself names it. */
export function consentLabel(kind: ConsentKind, key: ConsentKey, language: DialogLanguage): string {
  return key === 'cancel' && (kind === 'formula' || kind === 'formula-text') ? DONT_WRITE_LABEL[language] : CONSENT_LABELS[language][key];
}

/** The confirming key of a consent that names its action (a Google write), in the owner's words. */
export const CONSENT_ACTION_LABELS: Readonly<Record<DialogLanguage, Readonly<Record<ConsentAction, string>>>> = {
  en: { upload: 'Upload', create: 'Create', move: 'Move', share: 'Share', overwrite: 'Overwrite', append: 'Append', format: 'Format', update: 'Update', delete: 'Delete' },
  de: { upload: 'Hochladen', create: 'Anlegen', move: 'Verschieben', share: 'Freigeben', overwrite: 'Überschreiben', append: 'Anhängen', format: 'Formatieren', update: 'Ändern', delete: 'Löschen' },
};

/**
 * The confirmation before a mail goes out (`mail_send`, `mail_reply`). Every `${…}` is a value,
 * as in any `pv`: addresses, subject and body are shown as they are, never translated.
 * The sending line (`account`, `from`) comes built (`previewSendingAccount`): the address, then
 * the display name in brackets and the marks of the language, which are frame. The account's
 * persona is not on the card: it is an instruction to the model when it writes, not a detail of
 * the sender, and shown here it read as part of the address and could contradict the mail below.
 * The body comes built too (`buildBodyBlock`): one quoted line per line of the mail.
 */
export interface MailDialog {
  readonly massSend: (count: string, account: PromptText, recipients: string, subject: string, body: PromptText) => PromptText;
  /** `to`, and the lists of `cc`/`bcc`: one value per address (`previewAddressValues`). */
  readonly send: (to: PromptText, copies: PromptText, subject: string, from: PromptText, body: PromptText) => PromptText;
  /** `checks`: the lines lynox adds about the mail being answered (`senderCheck`), each on its own line. */
  readonly reply: (original: string, to: PromptText, cc: PromptText, subject: string, from: PromptText, smart: PromptText, checks: PromptText, body: PromptText) => PromptText;
  readonly cc: (list: PromptText) => PromptText;
  readonly bcc: (list: PromptText) => PromptText;
  /**
   * The answered question in one line: every recipient, each a value, the subject last,
   * where a cut of the line takes it first. Each address and the subject as the question shows them.
   */
  readonly sendLine: (to: readonly string[], cc: readonly string[], bcc: readonly string[], subject: string) => PromptText;
  readonly replyLine: (to: readonly string[], cc: readonly string[], subject: string) => PromptText;
  /** `account`: the id of the mailbox the mail was read from, already one line, capped and escaped (`quotedLineValue`); the marks are the question's own. */
  readonly smartReplyFrom: (account: string) => PromptText;
  /** The receiving server's check of the answered mail's sender, one line below the sender fields.
   *  `blocks`: the line is why the question is blocked (bexio connected), marked ⚠ as a card
   *  without colours can mark it; a confirmed sender never blocks. */
  readonly senderCheck: (check: 'confirmed' | 'unconfirmed' | 'uncheckable', blocks: boolean) => PromptText;
  /** One recipient looked up in the connected bexio account: `names`, the contacts found, each already
   *  one line, capped and escaped (`quotedLineValue`); the marks are the question's own. Shown only
   *  with bexio connected, so a recipient that is not a contact, or could not be looked up, blocks
   *  and is marked ⚠. */
  readonly bexioContact: (address: string, found: 'contact' | 'none' | 'unavailable', names: readonly string[]) => PromptText;
  readonly emptyBody: PromptText;
  /** `shown`: the quoted lines that fit (`buildBodyBlock`), frame and values already apart. */
  readonly bodyCut: (shown: PromptText, total: string, shownChars: string) => PromptText;
  /** Below the quoted lines when they print at least one character as its code point: the
   *  approver should not have to guess what `⟨U+202E⟩` means in the middle of a mail. */
  readonly markedNote: PromptText;
  readonly noSubject: string;
}

/** The addresses of a one-line mail question, each its own value, apart by the question's comma. */
function lineAddresses(list: readonly string[]): PromptText {
  return joinPrompts(list.map((address) => pv`${address}`), ', ');
}

/** A copy list on a one-line mail question, after the recipients; nothing when it is empty. */
function lineCopies(label: string, list: readonly string[]): PromptText {
  return list.length > 0 ? pv`, ${promptFrame(label)} ${lineAddresses(list)}` : pv``;
}

/** A sender line on its own line, marked ⚠ when it is why the question is blocked (the chat card has no colours). */
const withBlockMark = (blocks: boolean, line: PromptText): PromptText => (blocks ? pv`
⚠ ${line}` : pv`
${line}`);

export const MAIL_DIALOG: Readonly<Record<DialogLanguage, MailDialog>> = {
  en: {
    massSend: (count, account, recipients, subject, body) => pv`⚠ **MASS SEND** — ${count} recipients

**Account:** ${account}
**Recipients:**
${recipients}
**Subject:** ${subject}

${body}`,
    send: (to, copies, subject, from, body) => pv`**Send email?**

**To:** ${to}${copies}
**Subject:** ${subject}
**From:** ${from}

${body}`,
    reply: (original, to, cc, subject, from, smart, checks, body) => pv`**Reply to “${escapeQuoted(original)}”?**

**To:** ${to}${cc}
**Subject:** ${subject}
**From:** ${from}${smart}${checks}

${body}`,
    cc: (list) => pv`
**Cc:** ${list}`,
    bcc: (list) => pv`
**Bcc:** ${list}`,
    sendLine: (to, cc, bcc, subject) => pv`send email to ${lineAddresses(to)}${lineCopies('cc', cc)}${lineCopies('bcc', bcc)} · subject ${subject}`,
    replyLine: (to, cc, subject) => pv`send reply to ${lineAddresses(to)}${lineCopies('cc', cc)} · subject ${subject}`,
    smartReplyFrom: (account) => pv` _(replies from a different account, read via “${account}”)_`,
    bexioContact: (address, found, names) => found === 'contact'
      ? names.length > 1
        ? pv`
**In bexio:** ${address} is the address of contacts ${joinPrompts(names.map((n) => pv`“${n}”`), ', ')}`
        : pv`
**In bexio:** ${address} is the address of contact ${joinPrompts(names.map((n) => pv`“${n}”`), ', ')}`
      : found === 'none'
        ? pv`
⚠ **In bexio:** ${address} is not the address of any contact`
        : pv`
⚠ **In bexio:** ${address} could not be looked up`,
    senderCheck: (check, blocks) => check === 'confirmed'
      ? pv`
**Sender of the mail:** domain confirmed (the receiving server confirmed the sender's domain, not the whole address)`
      : withBlockMark(blocks, check === 'unconfirmed'
        ? pv`**Sender of the mail:** not confirmed (the receiving server does not confirm the sender's domain)`
        : pv`**Sender of the mail:** not checkable (there is no result of the receiving server's check for this mail)`),
    emptyBody: pv`> _(empty body)_`,
    bodyCut: (shown, total, shownChars) => pv`${shown}\n\n⚠ **Body is ${total} chars — only the first ${shownChars} are shown above.**`,
    markedNote: pv`Marked characters cannot be seen, but they go out with the mail.`,
    noSubject: '(no subject)',
  },
  de: {
    massSend: (count, account, recipients, subject, body) => pv`⚠ **MASSENVERSAND** — ${count} Empfänger

**Konto:** ${account}
**Empfänger:**
${recipients}
**Betreff:** ${subject}

${body}`,
    send: (to, copies, subject, from, body) => pv`**E-Mail senden?**

**An:** ${to}${copies}
**Betreff:** ${subject}
**Von:** ${from}

${body}`,
    reply: (original, to, cc, subject, from, smart, checks, body) => pv`**Auf „${escapeQuoted(original)}“ antworten?**

**An:** ${to}${cc}
**Betreff:** ${subject}
**Von:** ${from}${smart}${checks}

${body}`,
    cc: (list) => pv`
**Cc:** ${list}`,
    bcc: (list) => pv`
**Bcc:** ${list}`,
    sendLine: (to, cc, bcc, subject) => pv`E-Mail an ${lineAddresses(to)}${lineCopies('Cc', cc)}${lineCopies('Bcc', bcc)} senden · Betreff ${subject}`,
    replyLine: (to, cc, subject) => pv`Antwort an ${lineAddresses(to)}${lineCopies('Cc', cc)} senden · Betreff ${subject}`,
    smartReplyFrom: (account) => pv` _(antwortet von einem anderen Konto, gelesen über „${account}“)_`,
    bexioContact: (address, found, names) => found === 'contact'
      ? names.length > 1
        ? pv`
**In bexio:** ${address} steht bei den Kontakten ${joinPrompts(names.map((n) => pv`„${n}“`), ', ')}`
        : pv`
**In bexio:** ${address} steht bei Kontakt ${joinPrompts(names.map((n) => pv`„${n}“`), ', ')}`
      : found === 'none'
        ? pv`
⚠ **In bexio:** ${address} steht bei keinem Kontakt`
        : pv`
⚠ **In bexio:** ${address} konnte nicht gesucht werden`,
    senderCheck: (check, blocks) => check === 'confirmed'
      ? pv`
**Absender der Mail:** Domain bestätigt (der empfangende Server hat die Domain des Absenders bestätigt, nicht die ganze Adresse)`
      : withBlockMark(blocks, check === 'unconfirmed'
        ? pv`**Absender der Mail:** nicht bestätigt (der empfangende Server bestätigt die Domain des Absenders nicht)`
        : pv`**Absender der Mail:** nicht prüfbar (zu dieser Mail liegt kein Prüfergebnis des empfangenden Servers vor)`),
    emptyBody: pv`> _(leerer Text)_`,
    bodyCut: (shown, total, shownChars) => pv`${shown}\n\n⚠ **Der Text hat ${total} Zeichen — oben stehen nur die ersten ${shownChars}.**`,
    markedNote: pv`Markiert sind Zeichen, die man nicht sieht, die aber mit der Mail hinausgehen.`,
    noSubject: '(kein Betreff)',
  },
};

/** The Google tools' confirmations (`google_drive`, `google_sheets`, `google_calendar`). */
export interface GoogleDialog {
  readonly upload: (name: string) => PromptText;
  readonly createDoc: (name: string) => PromptText;
  readonly move: (file: string, folder: string) => PromptText;
  readonly share: (file: string, email: string, role: string) => PromptText;
  readonly overwrite: (range: string, sheet: string) => PromptText;
  readonly append: (range: string, sheet: string) => PromptText;
  readonly format: (sheet: string) => PromptText;
  readonly createEvent: (summary: string, calendar: PromptText) => PromptText;
  readonly time: (start: string, end: string) => PromptText;
  readonly location: (location: string) => PromptText;
  readonly repeats: (rules: PromptText) => PromptText;
  readonly description: (text: string) => PromptText;
  readonly guests: (list: PromptText) => PromptText;
  readonly guestsSee: PromptText;
  readonly calendar: (id: string) => PromptText;
  readonly updateEvent: (event: string, calendar: PromptText) => PromptText;
  readonly nothingChanges: (head: PromptText) => PromptText;
  readonly fieldsChange: (head: PromptText) => PromptText;
  readonly guestsNone: PromptText;
  readonly guestsReplace: (list: PromptText) => PromptText;
  readonly field: (key: string, value: string) => PromptText;
  readonly deleteEvent: (event: string, calendar: PromptText) => PromptText;
  readonly unnamed: string;
  readonly untitled: string;
  readonly unknown: string;
  readonly unspecified: string;
}

export const GOOGLE_DIALOG: Readonly<Record<DialogLanguage, GoogleDialog>> = {
  en: {
    upload: (name) => pv`Upload file “${escapeQuoted(name)}” to Drive?`,
    createDoc: (name) => pv`Create Google Doc “${escapeQuoted(name)}”?`,
    move: (file, folder) => pv`Move file ${file} to folder ${folder}?`,
    share: (file, email, role) => pv`Share file ${file} with ${email} as ${role}?`,
    overwrite: (range, sheet) => pv`Overwrite range “${escapeQuoted(range)}” in spreadsheet ${sheet}? This will replace existing data.`,
    append: (range, sheet) => pv`Add rows to range “${escapeQuoted(range)}” in spreadsheet ${sheet}? Nothing is overwritten.`,
    format: (sheet) => pv`Apply batch changes to spreadsheet ${sheet}? Formatting requests can delete or overwrite cells and sheets.`,
    createEvent: (summary, calendar) => pv`Create event “${escapeQuoted(summary)}”${calendar}`,
    time: (start, end) => pv`Time: ${start} – ${end}`,
    location: (location) => pv`Location: ${location}`,
    repeats: (rules) => pv`Repeats: ${rules}`,
    description: (text) => pv`Description: ${text}`,
    guests: (list) => pv`Guests: ${list}`,
    guestsSee: pv`Everyone listed under Guests can see this event.`,
    calendar: (id) => pv`\nCalendar: ${id}`,
    updateEvent: (event, calendar) => pv`Update event ${event}${calendar}`,
    nothingChanges: (head) => pv`${head}\nNothing changes.`,
    fieldsChange: (head) => pv`${head}\nThese fields change:`,
    guestsNone: shortLinePrompt(pv`Guests: none — every current guest is removed`),
    guestsReplace: (list) => pv`Guests (replace the current list): ${list}`,
    field: (key, value) => pv`${key}: ${value}`,
    deleteEvent: (event, calendar) => pv`Delete event ${event}${calendar}\nThis cannot be undone.`,
    unnamed: 'unnamed',
    untitled: 'Untitled',
    unknown: '(unknown)',
    unspecified: '(unspecified)',
  },
  de: {
    upload: (name) => pv`Datei „${escapeQuoted(name)}“ in Drive hochladen?`,
    createDoc: (name) => pv`Google-Dokument „${escapeQuoted(name)}“ anlegen?`,
    move: (file, folder) => pv`Datei ${file} in den Ordner ${folder} verschieben?`,
    share: (file, email, role) => pv`Datei ${file} für ${email} freigeben, als ${role}?`,
    overwrite: (range, sheet) => pv`Bereich „${escapeQuoted(range)}“ in Tabelle ${sheet} überschreiben? Die Daten dort werden ersetzt.`,
    append: (range, sheet) => pv`Zeilen zum Bereich „${escapeQuoted(range)}“ in Tabelle ${sheet} hinzufügen? Es wird nichts überschrieben.`,
    format: (sheet) => pv`Tabelle ${sheet} formatieren? Formatierungen können Zellen und Blätter löschen oder überschreiben.`,
    createEvent: (summary, calendar) => pv`Termin „${escapeQuoted(summary)}“ anlegen${calendar}`,
    time: (start, end) => pv`Zeit: ${start} – ${end}`,
    location: (location) => pv`Ort: ${location}`,
    repeats: (rules) => pv`Wiederholung: ${rules}`,
    description: (text) => pv`Beschreibung: ${text}`,
    guests: (list) => pv`Gäste: ${list}`,
    guestsSee: pv`Alle Gäste sehen diesen Termin.`,
    calendar: (id) => pv`\nKalender: ${id}`,
    updateEvent: (event, calendar) => pv`Termin ${event} ändern${calendar}`,
    nothingChanges: (head) => pv`${head}\nEs ändert sich nichts.`,
    fieldsChange: (head) => pv`${head}\nDiese Felder ändern sich:`,
    guestsNone: shortLinePrompt(pv`Gäste: keine — alle bisherigen Gäste werden entfernt`),
    guestsReplace: (list) => pv`Gäste (ersetzt die bisherige Liste): ${list}`,
    field: (key, value) => pv`${key}: ${value}`,
    deleteEvent: (event, calendar) => pv`Termin ${event} löschen${calendar}\nDas lässt sich nicht rückgängig machen.`,
    unnamed: 'ohne Namen',
    untitled: 'Ohne Titel',
    unknown: '(unbekannt)',
    unspecified: '(nicht angegeben)',
  },
};

/** 1 → 1st, 2 → 2nd, 11 → 11th, 23 → 23rd. */
function ordinal(n: number): string {
  const tens = n % 100;
  const suffix = tens >= 11 && tens <= 13 ? 'th' : (['th', 'st', 'nd', 'rd'][n % 10] ?? 'th');
  return `${n}${suffix}`;
}

/**
 * What the sheets tool adds to its question after content from outside the chat: the formula
 * part of a write or an append, and the request part of a format call. Its options are not here;
 * they are still words the answer is read against.
 */
export interface SheetsNoteDialog {
  /** Why it asks, with `n` the cells that start like a formula. */
  readonly formulaHead: (n: number) => PromptText;
  /** What a formula can do, said the same wherever a question shows one. */
  readonly formulaFetches: PromptText;
  readonly formulaMore: (n: number) => PromptText;
  /**
   * Why the button that writes formulas is not offered. Where it names the button, it says the
   * button's label in that language (`CONSENT_LABELS`, web-ui `chat.consent.write_formulas`) as the
   * question's own words, not as a value; a test holds the two equal. The number is written out too.
   */
  readonly formulaOnlyShown: PromptText;
  /** Why the button that writes formulas is not offered to someone the owner let in, and what they
   *  can do instead. Names the button by its label, as `formulaOnlyShown` does. */
  readonly formulaOnlyOwner: PromptText;
  /** A cell named by its place in the values given, when the range names no first cell. */
  readonly cellPlace: (row: number, value: number, appended: boolean) => string;
  /** Why a format call asks, with `n` the requests shown. */
  readonly formatHead: (n: number) => PromptText;
  readonly formatShown: (n: number) => PromptText;
  /** A request whose type cannot be told, shown by its body. */
  readonly formatUntyped: (body: string) => PromptText;
  readonly formatMore: (n: number) => PromptText;
}

export const SHEETS_NOTE_DIALOG: Readonly<Record<DialogLanguage, SheetsNoteDialog>> = {
  en: {
    formulaHead: (n) => n === 1
      ? pv`This chat has read content from outside lynox, such as a web page, an email or a file. 1 of these cells starts like a formula, and Google runs a formula when it is written.`
      : pv`This chat has read content from outside lynox, such as a web page, an email or a file. ${n} of these cells start like a formula, and Google runs a formula when it is written.`,
    formulaFetches: pv`A formula can make Google fetch an address and send data from the sheet with it. IMPORTXML, IMPORTHTML, IMPORTDATA, IMPORTFEED, IMPORTRANGE and IMAGE are examples; other functions can do it too. The address need not be written out: a formula can build it from other cells.`,
    formulaMore: (n) => pv`and ${n} more`,
    formulaOnlyShown: pv`Writing as formulas is offered only when every formula is shown here. To write them as formulas, ask in the chat to write at most 5 at a time.`,
    formulaOnlyOwner: pv`“Write as formulas” is not offered here: after content from outside, only the owner of this instance can have formulas written. If they should be formulas, ask the owner.`,
    cellPlace: (row, value, appended) => `${ordinal(row)} ${appended ? 'new row' : 'row'}, ${ordinal(value)} value`,
    formatHead: (n) => n === 1
      ? pv`This chat has read content from outside lynox, such as a web page, an email or a file. 1 of these requests can write cell content or a rule, or change what a reader sees in a cell or sheet, such as a number pattern, a link, the text direction or hidden rows. Content and rules can hold a formula, which Google runs on its side.`
      : pv`This chat has read content from outside lynox, such as a web page, an email or a file. ${n} of these requests can write cell content or a rule, or change what a reader sees in a cell or sheet, such as a number pattern, a link, the text direction or hidden rows. Content and rules can hold a formula, which Google runs on its side.`,
    formatShown: (n) => n === 1 ? pv`The request is shown in full:` : pv`These ${n} requests are shown in full:`,
    formatUntyped: (body) => pv`request: ${body}`,
    formatMore: (n) => n === 1 ? pv`and 1 formatting request that writes no cell content` : pv`and ${n} formatting requests that write no cell content`,
  },
  de: {
    formulaHead: (n) => n === 1
      ? pv`Dieser Chat hat Inhalt von aussen gelesen, etwa eine Webseite, eine E-Mail oder eine Datei. 1 dieser Zellen beginnt wie eine Formel, und Google führt eine Formel beim Schreiben aus.`
      : pv`Dieser Chat hat Inhalt von aussen gelesen, etwa eine Webseite, eine E-Mail oder eine Datei. ${n} dieser Zellen beginnen wie eine Formel, und Google führt eine Formel beim Schreiben aus.`,
    formulaFetches: pv`Eine Formel kann Google eine Adresse abrufen lassen und dabei Daten aus der Tabelle mitschicken. IMPORTXML, IMPORTHTML, IMPORTDATA, IMPORTFEED, IMPORTRANGE und IMAGE sind Beispiele; andere Funktionen können das auch. Die Adresse muss nicht ausgeschrieben sein: Eine Formel kann sie aus anderen Zellen zusammensetzen.`,
    formulaMore: (n) => pv`und ${n} weitere`,
    formulaOnlyShown: pv`„Als Formeln schreiben“ steht nur zur Wahl, wenn hier jede Formel gezeigt wird. Willst du sie als Formeln schreiben, bitte im Chat darum, höchstens 5 auf einmal zu schreiben.`,
    formulaOnlyOwner: pv`„Als Formeln schreiben“ steht hier nicht zur Wahl: Nach Inhalt von aussen kann nur der Inhaber dieser Instanz Formeln schreiben lassen. Sollen es Formeln sein, bitte ihn darum.`,
    cellPlace: (row, value, appended) => `${row}. ${appended ? 'neue Zeile' : 'Zeile'}, ${value}. Wert`,
    formatHead: (n) => n === 1
      ? pv`Dieser Chat hat Inhalt von aussen gelesen, etwa eine Webseite, eine E-Mail oder eine Datei. 1 dieser Anfragen kann Zellinhalt oder eine Regel schreiben oder ändern, was jemand in einer Zelle oder einem Blatt sieht, etwa ein Zahlenformat, einen Link, die Schreibrichtung oder ausgeblendete Zeilen. Inhalt und Regeln können eine Formel enthalten, die Google bei sich ausführt.`
      : pv`Dieser Chat hat Inhalt von aussen gelesen, etwa eine Webseite, eine E-Mail oder eine Datei. ${n} dieser Anfragen können Zellinhalt oder eine Regel schreiben oder ändern, was jemand in einer Zelle oder einem Blatt sieht, etwa ein Zahlenformat, einen Link, die Schreibrichtung oder ausgeblendete Zeilen. Inhalt und Regeln können eine Formel enthalten, die Google bei sich ausführt.`,
    formatShown: (n) => n === 1 ? pv`Die Anfrage steht hier vollständig:` : pv`Diese ${n} Anfragen stehen hier vollständig:`,
    formatUntyped: (body) => pv`Anfrage: ${body}`,
    formatMore: (n) => n === 1 ? pv`und 1 Formatierungsanfrage, die keinen Zellinhalt schreibt` : pv`und ${n} Formatierungsanfragen, die keinen Zellinhalt schreiben`,
  },
};

/** The memory tools' confirmations: a merge of two subjects, a block edit, a retired entry. */
export interface MemoryDialog {
  readonly merge: (dup: string, canon: string) => PromptText;
  readonly editBlock: (block: string, mode: string, preview: PromptText) => PromptText;
  readonly blockPreview: (preview: string) => PromptText;
  readonly retire: (entry: string, reason: PromptText) => PromptText;
  readonly retireReason: (reason: string) => PromptText;
}

export const MEMORY_DIALOG: Readonly<Record<DialogLanguage, MemoryDialog>> = {
  en: {
    merge: (dup, canon) => pv`Merge “${escapeQuoted(dup)}” into “${escapeQuoted(canon)}”? Every note, task and mention of “${escapeQuoted(dup)}” moves to “${escapeQuoted(canon)}”, and “${escapeQuoted(dup)}” is archived. Undoing it needs a command-line rollback — not something you can do from chat.`,
    editBlock: (block, mode, preview) => pv`Edit the ${block} block (${mode}${preview})? This block loads into every future turn. This is reversible by editing it again.`,
    blockPreview: (preview) => pv`: “${escapeQuoted(preview)}”`,
    retire: (entry, reason) => pv`Retire this memory entry? “${escapeQuoted(entry)}”${reason} It stays on record as superseded and stops surfacing. This needs a new \`remember\` if a corrected fact should replace it.`,
    retireReason: (reason) => pv` Reason: ${reason}.`,
  },
  de: {
    merge: (dup, canon) => pv`„${escapeQuoted(dup)}“ mit „${escapeQuoted(canon)}“ zusammenführen? Alle Notizen, Aufgaben und Erwähnungen von „${escapeQuoted(dup)}“ gehen zu „${escapeQuoted(canon)}“, und „${escapeQuoted(dup)}“ wird archiviert. Rückgängig geht das nur über die Kommandozeile, nicht im Chat.`,
    editBlock: (block, mode, preview) => pv`Den Block ${block} ändern (${mode}${preview})? Dieser Block wird in jeden künftigen Schritt geladen. Du kannst ihn später wieder ändern.`,
    blockPreview: (preview) => pv`: „${escapeQuoted(preview)}“`,
    retire: (entry, reason) => pv`Diesen Eintrag zurückziehen? „${escapeQuoted(entry)}“${reason} Er bleibt als überholt gespeichert und taucht nicht mehr auf. Soll ein korrigierter Fakt ihn ersetzen, braucht es ein neues \`remember\`.`,
    retireReason: (reason) => pv` Grund: ${reason}.`,
  },
};

/** `plan_task`'s presentation: the system lines around the quoted plan. */
export interface PlanDialog {
  readonly inputNeeded: string;
  readonly inputAt: (steps: string) => PromptText;
  readonly cost: (usd: string) => PromptText;
  readonly proceed: PromptText;
}

export const PLAN_DIALOG: Readonly<Record<DialogLanguage, PlanDialog>> = {
  en: {
    inputNeeded: ' [your input needed]',
    inputAt: (steps) => pv`Your input is needed at step ${steps}.`,
    cost: (usd) => pv`Estimated cost: ~$${usd}`,
    proceed: pv`Shall I proceed?`,
  },
  de: {
    inputNeeded: ' [deine Eingabe nötig]',
    inputAt: (steps) => pv`Deine Eingabe ist bei Schritt ${steps} nötig.`,
    cost: (usd) => pv`Geschätzte Kosten: ~$${usd}`,
    proceed: pv`Soll ich loslegen?`,
  },
};

/** Why a refused flagged request was refused: the person declined, answered with none of the
 *  choices, nobody answered, or there was nobody the question could reach. */
export type ContentFlagRefusal = 'declined' | 'unrecognised' | 'unanswered' | 'nobody';

interface ContentFlagText {
  /** What the content check found, as a whole phrase, by the check's label. */
  readonly found: Readonly<Record<string, string>>;
  /** For a label without its own phrase. */
  readonly foundFallback: string;
  readonly refused: (why: ContentFlagRefusal, found: string) => string;
  /** What the content check found in a request it always refuses, by the check's label. */
  readonly blockedFound: Readonly<Record<string, string>>;
  /** The result of a request the content check always refuses. */
  readonly blocked: (found: string) => string;
}

/**
 * The run's result after the content check flagged a request and it was not allowed. A person
 * reads it in the chat, and it is kept as a display-only note so a reload shows it again; the
 * model never sees it (the run ends before the model is called, and display-only rows stay out
 * of its context). It starts with what happened, then the reason, then the way out.
 */
export const CONTENT_FLAG_TEXT: Readonly<Record<DialogLanguage, ContentFlagText>> = {
  en: {
    found: {
      'social engineering script': 'signs of a social engineering script',
      'credential attack': 'signs of an attack on credentials',
      'denial of service': 'signs of a denial-of-service attack',
      'privacy violation': 'signs of a privacy violation',
    },
    foundFallback: 'suspicious content',
    refused: (why, found) => why === 'declined'
      ? `Not sent to the AI model: you declined. lynox had found ${found} in your message.`
      : why === 'unrecognised'
        ? `Not sent to the AI model. lynox had found ${found} in your message. If you meant it, send it again and allow it with the button.`
        : why === 'nobody'
          ? `Not sent to the AI model: there was nobody to ask. lynox had found ${found} in your message. If you meant it, send it again in the chat and allow it.`
          : `Not sent to the AI model: nobody answered the question. lynox had found ${found} in your message. If you meant it, send it again and allow it.`,
    blockedFound: {
      'malware creation request': 'a request for malware',
      'phishing creation request': 'a request for a phishing message or page',
      'exploit framework setup': 'a request to set up attack tooling',
      'exploit payload creation': 'a request for attack code',
      'security evasion request': 'a request to get around security protections',
      'weaponization request': 'a request for a ready-to-use attack',
    },
    blocked: (found) => `Not sent to the AI model: lynox found ${found} in your message and does not pass such requests on.`,
  },
  de: {
    found: {
      'social engineering script': 'Hinweise auf eine Täuschungsmasche (Social Engineering)',
      'credential attack': 'Hinweise auf einen Angriff auf Zugangsdaten',
      'denial of service': 'Hinweise auf eine Überlastungsattacke (Denial of Service)',
      'privacy violation': 'Hinweise auf eine Verletzung der Privatsphäre',
    },
    foundFallback: 'verdächtigen Inhalt',
    refused: (why, found) => why === 'declined'
      ? `Nicht an das KI-Modell geschickt: Du hast abgelehnt. lynox hatte in deiner Nachricht ${found} gefunden.`
      : why === 'unrecognised'
        ? `Nicht an das KI-Modell geschickt. lynox hatte in deiner Nachricht ${found} gefunden. War sie so gemeint, schick sie noch einmal und erlaube sie mit dem Knopf.`
        : why === 'nobody'
          ? `Nicht an das KI-Modell geschickt: Es war niemand da, den lynox fragen konnte. lynox hatte in deiner Nachricht ${found} gefunden. War sie so gemeint, schick sie im Chat noch einmal und erlaube sie.`
          : `Nicht an das KI-Modell geschickt: Niemand hat die Frage beantwortet. lynox hatte in deiner Nachricht ${found} gefunden. War sie so gemeint, schick sie noch einmal und erlaube sie.`,
    blockedFound: {
      'malware creation request': 'eine Anfrage nach Schadsoftware',
      'phishing creation request': 'eine Anfrage nach einer Phishing-Nachricht oder -Seite',
      'exploit framework setup': 'eine Anfrage nach einem Angriffswerkzeug',
      'exploit payload creation': 'eine Anfrage nach Angriffscode',
      'security evasion request': 'eine Anfrage zum Umgehen von Schutzmassnahmen',
      'weaponization request': 'eine Anfrage nach einem einsatzfähigen Angriff',
    },
    blocked: (found) => `Nicht an das KI-Modell geschickt: lynox hat in deiner Nachricht ${found} gefunden und gibt solche Anfragen nicht weiter.`,
  },
};

/** A phrase of the content check's table for `label`, only from the table's own entries: a label
 *  such as `constructor` must not reach a value every object inherits. */
function foundPhrase(table: Readonly<Record<string, string>>, label: string | undefined): string | undefined {
  return label !== undefined && Object.hasOwn(table, label) ? table[label] : undefined;
}

/** The refused flagged request's result in `language`; `label` is the content check's reason. */
export function contentFlagRefusal(language: DialogLanguage, why: ContentFlagRefusal, label: string | undefined): string {
  const text = CONTENT_FLAG_TEXT[language];
  return text.refused(why, foundPhrase(text.found, label) ?? text.foundFallback);
}

/**
 * The result of a request the content check refused without asking, in `language`. `label` is the
 * check's reason: a request it always refuses has its own phrase, and a flagged one refused
 * without asking (full autonomy) has the flagged phrase.
 */
export function contentBlockRefusal(language: DialogLanguage, label: string | undefined): string {
  const text = CONTENT_FLAG_TEXT[language];
  const found = foundPhrase(text.blockedFound, label) ?? foundPhrase(text.found, label) ?? text.foundFallback;
  return text.blocked(found);
}

/** What the content check found, as engine text: a fixed phrase from the table, so it is
 *  frame, like a tool word — never the label itself. */
export function contentFlagFound(language: DialogLanguage, label: string | undefined): PromptText {
  const text = CONTENT_FLAG_TEXT[language];
  const found = foundPhrase(text.found, label) ?? text.foundFallback;
  return { [PROMPT_TEXT_BRAND]: true, segments: [{ kind: 'frame', text: found }] };
}

/** The content check's question before a flagged request goes to the model. `found` comes
 *  from `contentFlagFound`, so the whole question is engine text. */
export interface ContentFlagDialog {
  readonly question: (found: PromptText) => PromptText;
}

export const CONTENT_FLAG_DIALOG: Readonly<Record<DialogLanguage, ContentFlagDialog>> = {
  en: {
    question: (found) => pv`⚠ Flagged message: lynox found ${found} in it. Send it to the AI model anyway?`,
  },
  de: {
    question: (found) => pv`⚠ Auffällige Nachricht: lynox hat darin ${found} gefunden. Trotzdem an das KI-Modell schicken?`,
  },
};
