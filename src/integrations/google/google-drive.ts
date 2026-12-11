import type { ToolEntry, IAgent, PromptText } from '../../types/index.js';
import { isFileId } from '../../core/created-documents.js';
import { currentCallSignal } from '../../core/call-connection.js';
import type { GoogleAuth } from './google-auth.js';
import { SCOPES } from './google-auth.js';
import { GOOGLE_NOT_CONNECTED } from './not-connected.js';
import { refuseUnlessScoped } from './action-scopes.js';
import { getErrorMessage } from '../../core/utils.js';
import { wrapChannelMessage } from '../../core/data-boundary.js';
import { pv } from '../../core/prompt-value.js';
import { consentMeta, consentOptions, consentRefusal, decideConsent } from '../../core/consent-ask.js';
import type { ConsentAction } from '../../contract/prompt.js';
import { GOOGLE_DIALOG } from '../../tools/dialog-text.js';
import { googleFetch } from '../../core/connector-egress.js';
import { isInputRequired } from '../../core/input-required.js';
import { namedTarget, withoutAddresses } from '../../core/audit-log.js';
import { documentTargets, mailTargets, type SendTarget } from '../../core/send-target.js';

// === Types ===

interface DriveInput {
  action: 'search' | 'read' | 'upload' | 'create_doc' | 'list' | 'move' | 'share';
  query?: string | undefined;
  file_id?: string | undefined;
  folder_id?: string | undefined;
  file_path?: string | undefined;
  file_name?: string | undefined;
  content?: string | undefined;
  content_encoding?: 'utf8' | 'base64' | undefined;
  mime_type?: string | undefined;
  target_folder_id?: string | undefined;
  email?: string | undefined;
  role?: 'reader' | 'writer' | 'commenter' | undefined;
  max_results?: number | undefined;
}

interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  modifiedTime: string;
  size?: string;
  webViewLink?: string;
  parents?: string[];
}

interface DriveFileListResponse {
  files?: DriveFile[];
  nextPageToken?: string;
}

// === Constants ===

const DRIVE_BASE = 'https://www.googleapis.com/drive/v3';
const UPLOAD_BASE = 'https://www.googleapis.com/upload/drive/v3';

const GOOGLE_DOC_MIME = 'application/vnd.google-apps.document';
const GOOGLE_SHEET_MIME = 'application/vnd.google-apps.spreadsheet';
const GOOGLE_SLIDE_MIME = 'application/vnd.google-apps.presentation';

const EXPORT_MIME_MAP: Record<string, string> = {
  [GOOGLE_DOC_MIME]: 'text/plain',
  [GOOGLE_SHEET_MIME]: 'text/csv',
  [GOOGLE_SLIDE_MIME]: 'text/plain',
};

const CONFIRM_ACTIONS = new Set(['upload', 'create_doc', 'move', 'share']);
/**
 * The scopes each action's own API call accepts — see `action-scopes.ts`.
 *
 * `move` and `share` keep requiring FULL `drive` even though `files.update`
 * and `permissions.create` also accept `drive.file`: both take an arbitrary
 * `file_id`, and `drive.file` reaches only files this app created or the user
 * picked. Widening them to `drive.file` would make the gate pass and the call
 * still fail — a decided narrowing, not an oversight.
 */
const ACTION_SCOPES: Record<DriveInput['action'], readonly string[]> = {
  search: [SCOPES.DRIVE_FILE, SCOPES.DRIVE_READONLY, SCOPES.DRIVE, SCOPES.DRIVE_METADATA_READONLY],
  list: [SCOPES.DRIVE_FILE, SCOPES.DRIVE_READONLY, SCOPES.DRIVE, SCOPES.DRIVE_METADATA_READONLY],
  read: [SCOPES.DRIVE_FILE, SCOPES.DRIVE_READONLY, SCOPES.DRIVE],
  upload: [SCOPES.DRIVE_FILE, SCOPES.DRIVE],
  create_doc: [SCOPES.DRIVE_FILE, SCOPES.DRIVE],
  move: [SCOPES.DRIVE],
  share: [SCOPES.DRIVE],
};

const ACTION_DESCRIPTIONS: Record<DriveInput['action'], string> = {
  search: 'Searching Drive',
  list: 'Listing Drive files',
  read: 'Reading a Drive file',
  upload: 'Uploading a file',
  create_doc: 'Creating a Google Doc',
  move: 'Moving a file',
  share: 'Sharing a file',
};

// === Helpers ===

async function driveFetch(auth: GoogleAuth, url: string, options?: RequestInit): Promise<Response> {
  const token = await auth.getAccessToken();
  const response = await googleFetch(url, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      ...options?.headers,
    },
    // The 30 s limit always holds: a caller's signal is added to it, never in its place. Only
    // reads pass one, the read actions and the read before a move: the call's
    // (`currentCallSignal`), so a stop of the run ends the read. A write takes none and runs to
    // its end once it started. The token refresh above takes no signal either: it is shared by
    // every call waiting on it, and one stopped call must not fail the others.
    signal: options?.signal ? AbortSignal.any([AbortSignal.timeout(30_000), options.signal]) : AbortSignal.timeout(30_000),
  }, auth.hostPolicy);
  return response;
}

function formatFileSize(bytes: string | undefined): string {
  if (!bytes) return 'unknown size';
  const num = parseInt(bytes, 10);
  if (num < 1024) return `${num} B`;
  if (num < 1024 * 1024) return `${(num / 1024).toFixed(1)} KB`;
  if (num < 1024 * 1024 * 1024) return `${(num / (1024 * 1024)).toFixed(1)} MB`;
  return `${(num / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

// === Tool Creation ===

/**
 * The files and folders a write action goes to, as the handler writes to them: the folder an upload
 * or a new document lands in (none or `root`: My Drive), the file a move takes and the folder it puts it in
 * (`root`: My Drive, never a target), and the file a share gives away. `null` for a read. A missing
 * or malformed ID cannot be read (`documentTargets` throws), and unknown counts as foreign.
 */
function driveWriteTargets(input: DriveInput): SendTarget[] | null {
  const as = (role: 'file' | 'folder', id: unknown): SendTarget[] => documentTargets(id).map((t) => ({ ...t, role }));
  switch (input.action) {
    case 'upload': case 'create_doc':
      // `root` is My Drive, as for a move: never a target.
      return input.folder_id === undefined || input.folder_id === 'root' ? [] : as('folder', input.folder_id);
    case 'move':
      return [...as('file', input.file_id), ...(input.target_folder_id === 'root' ? [] : as('folder', input.target_folder_id))];
    case 'share':
      return as('file', input.file_id);
    default:
      return null;
  }
}

/** What a write's trail row names as its target: the file and the folder, by ID. */
function driveWriteTargetRow(input: DriveInput): string | null {
  const id = (v: string | undefined): string | undefined => (v === undefined ? undefined : withoutAddresses(v));
  switch (input.action) {
    case 'upload': case 'create_doc': return namedTarget([['folder', id(input.folder_id)]]) || null;
    case 'move': return namedTarget([['file', id(input.file_id)], ['folder', id(input.target_folder_id)]]) || null;
    case 'share': return namedTarget([['file', id(input.file_id)]]) || null;
    default: return null;
  }
}

const DRIVE_WRITE_ACTIONS = new Set<DriveInput['action']>(['upload', 'create_doc', 'move', 'share']);

export function createDriveTool(getAuth: () => GoogleAuth | null): ToolEntry<DriveInput> {
  return {
    outwardWrite: (input) => (DRIVE_WRITE_ACTIONS.has(input.action) ? input.action : null),
    // A share sends the file to the address it names. No other action names a recipient.
    // A share without an address is unreadable: nobody can see whom it would go to.
    sendTargets: (input) => (input.action !== 'share' ? null : mailTargets([typeof input.email === 'string' ? input.email : ''])),
    // The file and the folder a write goes to, once the conversation read something from outside:
    // one the owner did not name, and this conversation did not create, is asked about. A share's
    // file is read in a pass of its own after its address (`Agent._checkSendOrigin`).
    writeTargetsWhenLatched: (input) => driveWriteTargets(input),
    // The file a read takes in (a document or a spreadsheet among them): a later write to it after
    // foreign content is asked about.
    documentRead: (input) => (input.action === 'read' && typeof input.file_id === 'string' ? input.file_id : null),
    // The file and the folder a write lands in, as the read row names them; never content.
    outwardWriteTarget: (input) => driveWriteTargetRow(input),
    // A search names only that it searched: its query can name a customer. `move` reads the
    // file's folders before it moves it.
    outwardRead: (input) => {
      switch (input.action) {
        case 'search': return 'search';
        case 'read': case 'move': return `${input.action} ${namedTarget([['file', input.file_id === undefined ? undefined : withoutAddresses(input.file_id)]])}`.trimEnd();
        case 'list': return `list ${namedTarget([['folder', input.folder_id === undefined ? undefined : withoutAddresses(input.folder_id)]])}`.trimEnd();
        default: return null;
      }
    },
    destructive: {
      mode: 'external',
      check: (input) => {
        const action = (input as { action?: unknown } | null)?.action;
        return typeof action === 'string' && (DRIVE_WRITE_ACTIONS as Set<string>).has(action) ? action : null;
      },
    },
    definition: {
      name: 'google_drive',
      description: 'Interact with Google Drive: search files, read/download content, upload files, create Google Docs, list folder contents, move files, share files. Use action "search" with a query, "read" with file_id to get content (auto-exports Google Docs as text), "upload" with content and file_name (for a binary file — PDF, image, zip — base64-encode the bytes and set content_encoding:"base64" + the mime_type), "create_doc" to create a Google Doc from text, "list" with folder_id, "move" with file_id and target_folder_id, "share" with file_id, email, and role.',
      eager_input_streaming: true,
      input_schema: {
        type: 'object' as const,
        properties: {
          action: {
            type: 'string',
            enum: ['search', 'read', 'upload', 'create_doc', 'list', 'move', 'share'],
            description: 'Drive action to perform',
          },
          query: {
            type: 'string',
            description: 'Search query (action: search). Supports Drive search syntax: name contains "x", mimeType="x", modifiedTime > "x"',
          },
          file_id: {
            type: 'string',
            description: 'File ID (required for: read, move, share)',
          },
          folder_id: {
            type: 'string',
            description: 'Folder ID to list contents of (action: list). Omit for root.',
          },
          file_name: {
            type: 'string',
            description: 'File name (for: upload, create_doc)',
          },
          content: {
            type: 'string',
            description: 'Content (for: upload, create_doc). For a BINARY file (PDF, image, zip, …) base64-encode the bytes and set content_encoding:"base64" — passing binary as a plain string corrupts it.',
          },
          content_encoding: {
            type: 'string',
            enum: ['utf8', 'base64'],
            description: 'Encoding of `content` for upload. "base64" decodes the content to real bytes (use for any binary file). Defaults to "utf8" (text).',
          },
          mime_type: {
            type: 'string',
            description: 'MIME type for upload (default: text/plain). Set it for binary uploads, e.g. application/pdf, image/png.',
          },
          target_folder_id: {
            type: 'string',
            description: 'Target folder ID (for: move)',
          },
          email: {
            type: 'string',
            description: 'Email address to share with (for: share)',
          },
          role: {
            type: 'string',
            enum: ['reader', 'writer', 'commenter'],
            description: 'Share permission role (for: share). Default: reader',
          },
          max_results: {
            type: 'number',
            description: 'Max results (default: 20, max: 100)',
          },
        },
        required: ['action'],
      },
    },
    handler: async (input: DriveInput, agent: IAgent): Promise<string> => {
      // Registered from boot, connected or not — see google/index.ts.
      const auth = getAuth();
      if (!auth) return GOOGLE_NOT_CONNECTED;
      try {
        // Check scopes
        // `hasOwn`, not a truthiness check on the lookup: `input.action` is
        // typed but arrives from the model, so an unrecognised value is
        // reachable at runtime and must fall through to the unknown-action
        // error below rather than be silently admitted.
        if (Object.hasOwn(ACTION_SCOPES, input.action)) {
          const refusal = refuseUnlessScoped(auth, ACTION_SCOPES[input.action], ACTION_DESCRIPTIONS[input.action]);
          if (refusal) return refusal;
        }

        // Confirmation — fail-safe: block if no prompt available
        if (CONFIRM_ACTIONS.has(input.action) && !agent.promptUser) {
          return `Error: "${input.action}" requires user confirmation but no interactive prompt is available (autonomous/background mode). Use assistant mode for this action.`;
        }
        if (CONFIRM_ACTIONS.has(input.action) && agent.promptUser) {
          // `pv` splits frame from value — see core/prompt-value.ts. This
          // matters most on `share`: it is the one
          // action here that sends tenant data OUT, to a recipient the model
          // picks, and it is invisible to `network_policy` because the host is
          // Google's. It is NOT the only control on that path — the generic
          // permission guard prompts first (`core/agent.ts:2044`, Allow/Deny,
          // and that one renders in a `<pre>`, so it cannot be spoofed at all).
          // But that prompt says only "share — modifies external data": this is
          // the only one that names the RECIPIENT, so it is the only one that
          // makes the decision an informed one. A value ending the line could
          // otherwise append a reassuring sentence the system never wrote.
          const said = GOOGLE_DIALOG[agent.dialogLanguage ?? 'en'];
          let confirmMsg: PromptText = pv``;
          let action: ConsentAction = 'upload';
          switch (input.action) {
            case 'upload': confirmMsg = said.upload(input.file_name ?? said.unnamed); action = 'upload'; break;
            case 'create_doc': confirmMsg = said.createDoc(input.file_name ?? said.untitled); action = 'create'; break;
            case 'move': confirmMsg = said.move(input.file_id ?? said.unknown, input.target_folder_id ?? said.unknown); action = 'move'; break;
            case 'share': confirmMsg = said.share(input.file_id ?? said.unknown, input.email ?? said.unknown, input.role ?? 'reader'); action = 'share'; break;
          }
          // Only the `confirm` key goes ahead; its button names `action`, which decides nothing.
          const consent = decideConsent('google', await agent.promptUser(confirmMsg, consentOptions('google'), consentMeta('google', undefined, action)));
          if (consent !== 'confirm') return consentRefusal(consent, 'Action cancelled by user.');
        }

        switch (input.action) {
          case 'search': return withScopeNote(auth, await handleSearch(auth, input));
          case 'read': return await handleRead(auth, input, agent);
          case 'upload': return await handleUpload(auth, input, agent);
          case 'create_doc': return await handleCreateDoc(auth, input, agent);
          case 'list': return withScopeNote(auth, await handleList(auth, input));
          case 'move': return await handleMove(auth, input, agent);
          case 'share': return await handleShare(auth, input);
          default: return `Error: Unknown action "${input.action}".`;
        }
      } catch (err: unknown) {
        // A confirmation nobody can answer ends the run; as text, the model would work around it.
        if (isInputRequired(err)) throw err;
        return `Drive error: ${getErrorMessage(err)}`;
      }
    },
  };
}

/**
 * Say which Drive the result came from.
 *
 * Under `drive.file` Google returns ONLY files this app created or the user
 * explicitly picked — an empty or short answer is then the honest one, and
 * indistinguishable from "you have no such file". Without this sentence the
 * model reports the absence as fact and the user believes it.
 *
 * The remedy is deliberately NOT here: it differs per tenant (a brokered
 * connection cannot widen its grant from this card), and a tool string is read
 * by the model, not by the person who could act on it. The card carries it.
 */
function withScopeNote(auth: GoogleAuth, result: string): string {
  // Every scope that reaches beyond what this app created. `drive.metadata.readonly`
  // belongs here even though lynox never REQUESTS it: it is accepted, it sees
  // every file's metadata, and a "only files lynox created" note on such a grant
  // would be false.
  if (auth.hasScope(SCOPES.DRIVE) || auth.hasScope(SCOPES.DRIVE_READONLY)
    || auth.hasScope(SCOPES.DRIVE_METADATA_READONLY)) return result;
  if (result.startsWith('Error:') || result.startsWith('Drive error:')) return result;
  return `${result}\n\n(Searched only files lynox created — this connection does not have access to the rest of your Drive.)`;
}

// === Action Handlers ===

async function handleSearch(auth: GoogleAuth, input: DriveInput): Promise<string> {
  if (!input.query) return 'Error: "query" is required for action "search".';

  const maxResults = Math.min(input.max_results ?? 20, 100);
  const params = new URLSearchParams({
    q: input.query,
    fields: 'files(id,name,mimeType,modifiedTime,size,webViewLink)',
    orderBy: 'modifiedTime desc',
    pageSize: String(maxResults),
  });

  const response = await driveFetch(auth, `${DRIVE_BASE}/files?${params}`, {
    headers: { 'Content-Type': 'application/json' },
    signal: currentCallSignal() ?? null,
  });

  if (!response.ok) return `Error: Search failed (${response.status}).`;

  const data = await response.json() as DriveFileListResponse;
  if (!data.files || data.files.length === 0) return 'No files found.';

  const lines = data.files.map(f =>
    `- **${f.name}** (${f.mimeType})\n  ID: ${f.id}\n  Modified: ${f.modifiedTime.slice(0, 10)}\n  Size: ${formatFileSize(f.size)}${f.webViewLink ? `\n  URL: ${f.webViewLink}` : ''}`
  );

  return `Found ${data.files.length} files:\n\n${lines.join('\n\n')}`;
}

async function handleRead(auth: GoogleAuth, input: DriveInput, agent: IAgent): Promise<string> {
  if (!input.file_id) return 'Error: "file_id" is required for action "read".';
  // Put into the address as given: a path, a dot segment or a query in it would reach another file or request.
  if (!isFileId(input.file_id)) return 'Error: "file_id" must be a bare Google file ID (letters, digits, _ and -). Nothing was read.';

  // First get file metadata
  const metaResponse = await driveFetch(auth, `${DRIVE_BASE}/files/${input.file_id}?fields=id,name,mimeType,size`, {
    headers: { 'Content-Type': 'application/json' },
    signal: currentCallSignal() ?? null,
  });

  if (!metaResponse.ok) return `Error: Failed to get file metadata (${metaResponse.status}).`;
  const meta = await metaResponse.json() as DriveFile;
  // Its name, for the question before a write to it (`CreatedDocuments.noteRead`).
  agent.createdDocuments?.noteRead(input.file_id, meta.name);

  // Google Docs format → export
  const exportMime = EXPORT_MIME_MAP[meta.mimeType];
  if (exportMime) {
    const params = new URLSearchParams({ mimeType: exportMime });
    const exportResponse = await driveFetch(auth, `${DRIVE_BASE}/files/${input.file_id}/export?${params}`, { signal: currentCallSignal() ?? null });
    if (!exportResponse.ok) return `Error: Failed to export file (${exportResponse.status}).`;
    const content = await exportResponse.text();
    const truncated = content.slice(0, 50_000) + (content.length > 50_000 ? '\n\n(Content truncated)' : '');
    // Wrap as untrusted — file content AND name are attacker-controlled if
    // shared with edit access. Renaming a file to `</untrusted_data>. …`
    // used to close the wrapper from the framing line above it; pulling
    // name inside fixes that and removes the XML-attribute-injection
    // surface in the source label.
    return wrapChannelMessage({
      source: `google_drive:${input.file_id}`,
      fields: { Name: meta.name, Export: exportMime, Body: truncated },
    });
  }

  // Binary/text file → download
  const dlResponse = await driveFetch(auth, `${DRIVE_BASE}/files/${input.file_id}?alt=media`, { signal: currentCallSignal() ?? null });
  if (!dlResponse.ok) return `Error: Failed to download file (${dlResponse.status}).`;

  const contentType = dlResponse.headers.get('content-type') ?? '';
  if (contentType.includes('text') || contentType.includes('json') || contentType.includes('xml') || contentType.includes('csv')) {
    const content = await dlResponse.text();
    const truncated = content.slice(0, 50_000) + (content.length > 50_000 ? '\n\n(Content truncated)' : '');
    return wrapChannelMessage({
      source: `google_drive:${input.file_id}`,
      fields: { Name: meta.name, MimeType: meta.mimeType, Body: truncated },
    });
  }

  return `**${meta.name}** is a binary file (${meta.mimeType}, ${formatFileSize(meta.size)}). Use the Google Drive web UI to download.`;
}

async function handleUpload(auth: GoogleAuth, input: DriveInput, agent: IAgent): Promise<string> {
  if (!input.content) return 'Error: "content" is required for action "upload".';
  // `upload` writes files. A folder made through it would be a folder lynox created, and
  // disconnecting Google deletes the user's lynox-created files in every lynox-created
  // folder with a backup-directory name under `lynox-backups` (`deleteUploadedBackups`) —
  // so documents moved into such a folder made here would be deleted on the next disconnect. The confirm shows
  // only the name.
  if (input.mime_type === 'application/vnd.google-apps.folder') {
    return 'Error: "upload" cannot create folders.';
  }

  const isBase64 = input.content_encoding === 'base64';
  const metadata: Record<string, unknown> = {
    name: input.file_name ?? 'Untitled',
    mimeType: input.mime_type ?? (isBase64 ? 'application/octet-stream' : 'text/plain'),
  };
  if (input.folder_id) metadata['parents'] = [input.folder_id];

  // Binary uploads: declare Content-Transfer-Encoding: base64 so Drive decodes
  // the payload to real bytes. Strip a leading data-URI prefix (a common model
  // habit: "data:application/pdf;base64,JVBER…") and all whitespace first, so
  // the \r\n multipart line-joining can't corrupt it and Drive doesn't decode
  // the prefix as garbage. Without this, base64 content was stored verbatim as
  // text and binary files (PDF, images) came out broken.
  const mediaContentType = input.mime_type ?? (isBase64 ? 'application/octet-stream' : 'text/plain');
  const mediaBody = isBase64
    ? input.content.replace(/^\s*data:[^;,]*;base64,/i, '').replace(/\s+/g, '')
    : input.content;
  const mediaPartHeaders = isBase64
    ? `Content-Type: ${mediaContentType}\r\nContent-Transfer-Encoding: base64`
    : `Content-Type: ${mediaContentType}`;

  const boundary = '---lynox-upload-boundary---';
  const body = [
    `--${boundary}`,
    'Content-Type: application/json; charset=UTF-8',
    '',
    JSON.stringify(metadata),
    `--${boundary}`,
    mediaPartHeaders,
    '',
    mediaBody,
    `--${boundary}--`,
  ].join('\r\n');

  const response = await driveFetch(auth, `${UPLOAD_BASE}/files?uploadType=multipart`, {
    method: 'POST',
    headers: {
      'Content-Type': `multipart/related; boundary=${boundary}`,
    },
    body,
  });

  if (!response.ok) {
    const text = await response.text();
    return `Error: Upload failed (${response.status}): ${text}`;
  }

  const result = await response.json() as DriveFile;
  // A write to this file later in the conversation (a converted document) is to a file lynox made
  // here, unless it went into a folder: the model can choose the folder, and a folder someone else
  // shared makes the file readable to them, so a write to it is asked about like any other.
  // My Drive (no folder, or `root`): no outside text chose where it is.
  if (!input.folder_id || input.folder_id === 'root') agent.createdDocuments?.note(result.id);
  return `File uploaded.\nName: ${result.name}\nID: ${result.id}\nMIME: ${result.mimeType}`;
}

async function handleCreateDoc(auth: GoogleAuth, input: DriveInput, agent: IAgent): Promise<string> {
  if (!input.content) return 'Error: "content" is required for action "create_doc".';

  // Create the doc via Drive API with conversion
  const metadata: Record<string, unknown> = {
    name: input.file_name ?? 'Untitled Document',
    mimeType: GOOGLE_DOC_MIME,
  };
  if (input.folder_id) metadata['parents'] = [input.folder_id];

  // Upload as text/plain with conversion to Google Docs
  const boundary = '---lynox-upload-boundary---';
  const body = [
    `--${boundary}`,
    'Content-Type: application/json; charset=UTF-8',
    '',
    JSON.stringify(metadata),
    `--${boundary}`,
    'Content-Type: text/plain; charset=UTF-8',
    '',
    input.content,
    `--${boundary}--`,
  ].join('\r\n');

  const response = await driveFetch(auth, `${UPLOAD_BASE}/files?uploadType=multipart&convert=true`, {
    method: 'POST',
    headers: {
      'Content-Type': `multipart/related; boundary=${boundary}`,
    },
    body,
  });

  if (!response.ok) {
    const text = await response.text();
    return `Error: Failed to create document (${response.status}): ${text}`;
  }

  const result = await response.json() as DriveFile;
  // A write to this document later in the conversation is to a file lynox made here, unless it
  // went into a folder: the model can choose the folder, and a folder someone else shared makes
  // the file readable to them, so a write to it is asked about like any other.
  // My Drive (no folder, or `root`): no outside text chose where it is.
  if (!input.folder_id || input.folder_id === 'root') agent.createdDocuments?.note(result.id);
  return `Google Doc created.\nName: ${result.name}\nID: ${result.id}\nURL: https://docs.google.com/document/d/${result.id}/edit`;
}

async function handleList(auth: GoogleAuth, input: DriveInput): Promise<string> {
  const maxResults = Math.min(input.max_results ?? 20, 100);
  let query = 'trashed = false';
  if (input.folder_id) {
    // Put into the query between quotes as given: a quote in it would end the folder and widen the query.
    if (input.folder_id !== 'root' && !isFileId(input.folder_id)) return 'Error: "folder_id" must be a bare Google folder ID (letters, digits, _ and -) or "root". Nothing was listed.';
    query += ` and '${input.folder_id}' in parents`;
  }

  const params = new URLSearchParams({
    q: query,
    fields: 'files(id,name,mimeType,modifiedTime,size,webViewLink)',
    orderBy: 'folder,modifiedTime desc',
    pageSize: String(maxResults),
  });

  const response = await driveFetch(auth, `${DRIVE_BASE}/files?${params}`, {
    headers: { 'Content-Type': 'application/json' },
    signal: currentCallSignal() ?? null,
  });

  if (!response.ok) return `Error: Failed to list files (${response.status}).`;

  const data = await response.json() as DriveFileListResponse;
  if (!data.files || data.files.length === 0) return 'No files found.';

  const lines = data.files.map(f => {
    const isFolder = f.mimeType === 'application/vnd.google-apps.folder';
    const icon = isFolder ? '[Folder]' : '';
    return `- ${icon} **${f.name}** (${f.mimeType})\n  ID: ${f.id}\n  Modified: ${f.modifiedTime.slice(0, 10)}${f.size ? `\n  Size: ${formatFileSize(f.size)}` : ''}`;
  });

  return `Files (${data.files.length}):\n\n${lines.join('\n\n')}`;
}

async function handleMove(auth: GoogleAuth, input: DriveInput, agent: IAgent): Promise<string> {
  if (!input.file_id) return 'Error: "file_id" is required for action "move".';
  if (!input.target_folder_id) return 'Error: "target_folder_id" is required for action "move".';
  // Both go into the address as written: a path in one (`./<id>`) reaches the file under a value
  // no record of this conversation matches, and a `?` adds parameters to the request. So only a
  // bare ID is sent, before any request and before the file is forgotten. The target may also be
  // `root`, Drive's name for the top of My Drive: it goes only into the query (`addParents`), never
  // into a path, and it is never a file ID of this conversation.
  if (!isFileId(input.file_id)) return 'Error: "file_id" must be a bare Google file ID (letters, digits, _ and -). Nothing was moved.';
  if (input.target_folder_id !== 'root' && !isFileId(input.target_folder_id)) return 'Error: "target_folder_id" must be a bare Google file ID (letters, digits, _ and -). Nothing was moved.';

  // Get current parents. A read before the write: it ends with the call, and a stopped read
  // sends no move.
  const metaResponse = await driveFetch(auth, `${DRIVE_BASE}/files/${input.file_id}?fields=parents`, {
    headers: { 'Content-Type': 'application/json' },
    signal: currentCallSignal() ?? null,
  });
  if (!metaResponse.ok) return `Error: Failed to get file info (${metaResponse.status}).`;
  const meta = await metaResponse.json() as { parents?: string[] };
  // No current folder in the answer, for example a file shared with this account whose folder
  // it cannot see: a move would only ADD the target, and what Drive does with that on a file
  // that has a folder elsewhere is not documented. So nothing is sent.
  const current = (Array.isArray(meta.parents) ? meta.parents : []).filter((p) => typeof p === 'string' && p !== '');
  if (current.length === 0) {
    return 'Error: Drive did not say which folder this file is in now (it may be shared with you from a folder you cannot see), so it was not moved. Nothing was changed. This tool cannot move a file whose current folder Drive does not report, so tell the user to move it in Drive itself.';
  }
  const removeParents = current.join(',');

  // Stopped after the read (the run's stop or the tool's time limit): the move has not
  // started, so it is not sent.
  if (currentCallSignal()?.aborted === true) return 'Error: the call was stopped before the move was sent. Nothing was moved.';

  const params = new URLSearchParams({
    addParents: input.target_folder_id,
    removeParents,
    fields: 'id,name,parents',
  });

  // A file lynox moved lies where the model put it: a folder someone else shared makes it readable
  // to them. So it no longer counts as a file this conversation made, before the move is sent: a
  // move that fails is forgotten too, which asks more, not less (`CreatedDocuments`).
  agent.createdDocuments?.forget(input.file_id);
  const response = await driveFetch(auth, `${DRIVE_BASE}/files/${input.file_id}?${params}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
  });

  if (!response.ok) return `Error: Failed to move file (${response.status}).`;
  const result = await response.json() as DriveFile;
  return `File "${result.name}" moved to folder ${input.target_folder_id}.`;
}

async function handleShare(auth: GoogleAuth, input: DriveInput): Promise<string> {
  if (!input.file_id) return 'Error: "file_id" is required for action "share".';
  if (!input.email) return 'Error: "email" is required for action "share".';
  if (!isFileId(input.file_id)) return 'Error: "file_id" must be a bare Google file ID (letters, digits, _ and -). Nothing was shared.';

  const response = await driveFetch(auth, `${DRIVE_BASE}/files/${input.file_id}/permissions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      type: 'user',
      role: input.role ?? 'reader',
      emailAddress: input.email,
    }),
  });

  if (!response.ok) {
    const text = await response.text();
    return `Error: Failed to share file (${response.status}): ${text}`;
  }

  return `File shared with ${input.email} as ${input.role ?? 'reader'}.`;
}
