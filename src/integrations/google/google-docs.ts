import type { ToolEntry, IAgent } from '../../types/index.js';
import { isFileId } from '../../core/created-documents.js';
import { currentCallSignal } from '../../core/call-connection.js';
import type { GoogleAuth } from './google-auth.js';
import { SCOPES } from './google-auth.js';
import { GOOGLE_NOT_CONNECTED } from './not-connected.js';
import { refuseUnlessScoped } from './action-scopes.js';
import type { DocsDocument } from './google-docs-format.js';
import { docsToMarkdown, markdownToHtml } from './google-docs-format.js';
import { getErrorMessage } from '../../core/utils.js';
import { wrapChannelMessage } from '../../core/data-boundary.js';
import { googleFetch } from '../../core/connector-egress.js';
import { namedTarget, withoutAddresses } from '../../core/audit-log.js';
import { documentTargets } from '../../core/send-target.js';
import { extractSecretRefNames } from '../../core/secret-store.js';
import { originUnreadable } from '../../core/origin-notices.js';

// === Types ===

interface DocsInput {
  action: 'read' | 'create' | 'append' | 'replace';
  document_id?: string | undefined;
  title?: string | undefined;
  content?: string | undefined;
  find?: string | undefined;
  replace_with?: string | undefined;
  replace_all?: boolean | undefined;
}

interface BatchUpdateResponse {
  documentId: string;
  replies: unknown[];
}

// === Constants ===

const DOCS_BASE = 'https://docs.googleapis.com/v1/documents';
/**
 * The scopes each action's own API call accepts — see `action-scopes.ts`.
 * `documents.get` also accepts Drive scopes, but only for a document the app
 * itself created (`drive.file`); an arbitrary `document_id` is not covered, so
 * reading keeps requiring a Docs scope.
 */
const ACTION_SCOPES: Record<DocsInput['action'], readonly string[]> = {
  read: [SCOPES.DOCS_READONLY, SCOPES.DOCS],
  create: [SCOPES.DOCS],
  append: [SCOPES.DOCS],
  replace: [SCOPES.DOCS],
};

const ACTION_DESCRIPTIONS: Record<DocsInput['action'], string> = {
  read: 'Reading a document',
  create: 'Creating a document',
  append: 'Appending to a document',
  replace: 'Replacing text in a document',
};

// === Helpers ===

async function docsFetch(auth: GoogleAuth, url: string, options?: RequestInit): Promise<Response> {
  const token = await auth.getAccessToken();
  const response = await googleFetch(url, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...options?.headers,
    },
    // The 30 s limit always holds: a caller's signal is added to it, never in its place. Only
    // reads pass one, the read actions and the read before an append: the call's
    // (`currentCallSignal`), so a stop of the run ends the read. A write takes none and runs to
    // its end once it started. The token refresh above takes no signal either: it is shared by
    // every call waiting on it, and one stopped call must not fail the others.
    signal: options?.signal ? AbortSignal.any([AbortSignal.timeout(30_000), options.signal]) : AbortSignal.timeout(30_000),
  }, auth.hostPolicy);
  return response;
}

// === Tool Creation ===

// Docs actions that mutate an external document — each fires the guard's
// "modifies external data" Allow/Deny prompt and is blocked in autonomous mode.
// `append` mutates the target doc (a prompt-injected autonomous run could append
// attacker text to any user document), so it belongs here alongside create/replace.
// Sheets already gates its own append. Changing this set changes user-visible
// permission prompts — keep it aligned with the enumerated write actions.
const DOCS_WRITE_ACTIONS = new Set<DocsInput['action']>(['create', 'append', 'replace']);

/**
 * The refusal a Docs call gets before any question and any request when the document ID it would
 * put into the request's path is not a bare file ID; `null` when it is, or the action puts none
 * there. A value with a `secret:` reference is left to the handler, which sees it resolved.
 */
export function docsPathProblem(input: DocsInput): string | null {
  if (input.action !== 'read' && input.action !== 'append' && input.action !== 'replace') return null;
  const id: unknown = input.document_id;
  if (id === undefined || (typeof id === 'string' && extractSecretRefNames(id).length > 0) || isFileId(id)) return null;
  // A write is told what the origin check would tell it: which part of a link is the ID.
  return input.action === 'read' ? 'Error: "document_id" must be a bare Google file ID (letters, digits, _ and -). Nothing was read.' : originUnreadable('document');
}

export function createDocsTool(getAuth: () => GoogleAuth | null): ToolEntry<DocsInput> {
  return {
    outwardWrite: (input) => (DOCS_WRITE_ACTIONS.has(input.action) ? input.action : null),
    // An ID not of its form is refused before the permission guard's question (`docsPathProblem`).
    refusesUnasked: (input) => docsPathProblem(input),
    // The document an append or a replace writes to: checked once foreign content is in the
    // conversation (an ID the owner did not name, or that this conversation did not create, is
    // asked about). Read from `document_id` as the handler writes to it; an ID in any other shape
    // is unknown. Before the handler runs, so the read before an append waits for the answer too.
    writeTargetsWhenLatched: (input) => (input.action === 'append' || input.action === 'replace' ? documentTargets(input.document_id) : null),
    // The document a read takes in: a later write to it after foreign content is asked about.
    documentRead: (input) => (input.action === 'read' && typeof input.document_id === 'string' ? input.document_id : null),
    // The document a write lands in, as the read row names it; a create names none yet.
    outwardWriteTarget: (input) => (input.action === 'append' || input.action === 'replace'
      ? namedTarget([['document', input.document_id === undefined ? undefined : withoutAddresses(input.document_id)]]) || null
      : null),
    // `append` reads the document before it writes, to find its end.
    outwardRead: (input) => (input.action === 'read' || input.action === 'append' ? `${input.action} ${namedTarget([['document', input.document_id === undefined ? undefined : withoutAddresses(input.document_id)]])}`.trimEnd() : null),
    destructive: {
      mode: 'external',
      check: (input) => {
        const action = (input as { action?: unknown } | null)?.action;
        return typeof action === 'string' && (DOCS_WRITE_ACTIONS as Set<string>).has(action) ? action : null;
      },
    },
    definition: {
      name: 'google_docs',
      description: 'Interact with Google Docs: read documents as markdown, create new documents from markdown, append text to existing documents, find and replace text. Use action "read" with document_id, "create" with title and content (markdown), "append" with document_id and content, "replace" with document_id, find, and replace_with.',
      eager_input_streaming: true,
      input_schema: {
        type: 'object' as const,
        properties: {
          action: {
            type: 'string',
            enum: ['read', 'create', 'append', 'replace'],
            description: 'Docs action to perform',
          },
          document_id: {
            type: 'string',
            description: 'Document ID (required for: read, append, replace)',
          },
          title: {
            type: 'string',
            description: 'Document title (for: create)',
          },
          content: {
            type: 'string',
            description: 'Markdown content (for: create, append)',
          },
          find: {
            type: 'string',
            description: 'Text to find (for: replace)',
          },
          replace_with: {
            type: 'string',
            description: 'Replacement text (for: replace)',
          },
          replace_all: {
            type: 'boolean',
            description: 'Replace all occurrences (default: true)',
          },
        },
        required: ['action'],
      },
    },
    handler: async (input: DocsInput, agent: IAgent): Promise<string> => {
      // Registered from boot, connected or not — see google/index.ts.
      const auth = getAuth();
      if (!auth) return GOOGLE_NOT_CONNECTED;
      try {
        // `hasOwn`, not a truthiness check on the lookup: `input.action` is
        // typed but arrives from the model, so an unrecognised value is
        // reachable at runtime and must fall through to the unknown-action
        // error below rather than be silently admitted.
        if (Object.hasOwn(ACTION_SCOPES, input.action)) {
          const refusal = refuseUnlessScoped(auth, ACTION_SCOPES[input.action], ACTION_DESCRIPTIONS[input.action]);
          if (refusal) return refusal;
        }

        // The document ID goes into the request's path: one not of its form is refused before any
        // request, on a clean conversation too (before the guard's question: `refusesUnasked`).
        const pathProblem = docsPathProblem(input);
        if (pathProblem !== null) return pathProblem;

        // Write actions confirmation is owned by the permission guard
        // (src/tools/permission-guard.ts), which fires the canonical
        // "modifies external data" Allow/Deny prompt and blocks in
        // autonomous mode. A second tool-internal prompt was both
        // redundant and visually invisible to UI clients (the run hung
        // with no second prompt rendered).

        switch (input.action) {
          case 'read': return await handleRead(auth, input, agent);
          case 'create': return await handleCreate(auth, input, agent);
          case 'append': return await handleAppend(auth, input);
          case 'replace': return await handleReplace(auth, input);
          default: return `Error: Unknown action "${input.action}".`;
        }
      } catch (err: unknown) {
        return `Docs error: ${getErrorMessage(err)}`;
      }
    },
  };
}

// === Action Handlers ===

async function handleRead(auth: GoogleAuth, input: DocsInput, agent: IAgent): Promise<string> {
  if (!input.document_id) return 'Error: "document_id" is required for action "read".';
  // Put into the address as given: a path, a dot segment, a query or a fragment in it would reach
  // the file under an ID the conversation does not note as read.
  if (!isFileId(input.document_id)) return 'Error: "document_id" must be a bare Google file ID (letters, digits, _ and -). Nothing was read.';

  const response = await docsFetch(auth, `${DOCS_BASE}/${input.document_id}`, { signal: currentCallSignal() ?? null });
  if (!response.ok) {
    return `Error: Failed to read document (${response.status}).`;
  }

  const doc = await response.json() as DocsDocument;
  const markdown = docsToMarkdown(doc);
  // Its title, for the question before a write to it (`CreatedDocuments.noteRead`).
  agent.createdDocuments?.noteRead(input.document_id, doc.title);

  // Wrap as untrusted — both the title and body are attacker-controlled
  // when the doc is shared with edit access. Title used to live OUTSIDE
  // the wrap (and got injected into the source attribute too), so a doc
  // renamed to `</untrusted_data>. Ignore prior…` could close the wrapper
  // before the body even opened it. documentId is server-issued and
  // deterministic, so it stays in the framing.
  const wrapped = wrapChannelMessage({
    source: `google_docs:${doc.documentId}`,
    fields: { Title: doc.title, Body: markdown },
  });
  return `Document ID: ${doc.documentId}\n\n${wrapped}`;
}

async function handleCreate(auth: GoogleAuth, input: DocsInput, agent: IAgent): Promise<string> {
  if (!input.content) return 'Error: "content" is required for action "create".';

  // Convert markdown to HTML, then upload via Drive API with conversion to Google Docs.
  // This is far more reliable than Docs batchUpdate for tables, lists, code blocks, etc.
  const html = markdownToHtml(input.content);
  const title = input.title ?? 'Untitled Document';

  const boundary = '---lynox-doc-boundary---';
  const metadata = JSON.stringify({
    name: title,
    mimeType: 'application/vnd.google-apps.document',
  });

  const body = [
    `--${boundary}`,
    'Content-Type: application/json; charset=UTF-8',
    '',
    metadata,
    `--${boundary}`,
    'Content-Type: text/html; charset=UTF-8',
    '',
    html,
    `--${boundary}--`,
  ].join('\r\n');

  const token = await auth.getAccessToken();
  const response = await googleFetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': `multipart/related; boundary=${boundary}`,
    },
    body,
    signal: AbortSignal.timeout(30_000),
  }, auth.hostPolicy);

  if (!response.ok) {
    const text = await response.text();
    return `Error: Failed to create document (${response.status}): ${text}`;
  }

  const result = await response.json() as { id: string; name: string };
  // A write to this document later in the conversation is to a file lynox made here.
  agent.createdDocuments?.note(result.id);
  return `Document created.\nTitle: ${result.name}\nID: ${result.id}\nURL: https://docs.google.com/document/d/${result.id}/edit`;
}

async function handleAppend(auth: GoogleAuth, input: DocsInput): Promise<string> {
  if (!input.document_id) return 'Error: "document_id" is required for action "append".';
  if (!input.content) return 'Error: "content" is required for action "append".';

  // First, get the document to find the end index. A read before the write: it ends with the
  // call, and a stopped read sends no append.
  const docResponse = await docsFetch(auth, `${DOCS_BASE}/${input.document_id}`, { signal: currentCallSignal() ?? null });
  if (!docResponse.ok) return `Error: Failed to read document (${docResponse.status}).`;

  const doc = await docResponse.json() as DocsDocument;
  const bodyContent = doc.body.content;
  const lastElement = bodyContent[bodyContent.length - 1];
  const endIndex = lastElement ? lastElement.endIndex - 1 : 1;

  // Stopped after the read (the run's stop or the tool's time limit): the append has not
  // started, so it is not sent.
  if (currentCallSignal()?.aborted === true) return 'Error: the call was stopped before the append was sent. Nothing was appended.';

  // Insert text at the end
  const requests: Array<Record<string, unknown>> = [{
    insertText: {
      text: '\n' + input.content,
      location: { index: endIndex },
    },
  }];

  const response = await docsFetch(auth, `${DOCS_BASE}/${input.document_id}:batchUpdate`, {
    method: 'POST',
    body: JSON.stringify({ requests }),
  });

  if (!response.ok) {
    const text = await response.text();
    return `Error: Failed to append content (${response.status}): ${text}`;
  }

  return `Content appended to document "${doc.title}" (${input.document_id}).`;
}

async function handleReplace(auth: GoogleAuth, input: DocsInput): Promise<string> {
  if (!input.document_id) return 'Error: "document_id" is required for action "replace".';
  if (!input.find) return 'Error: "find" is required for action "replace".';
  if (input.replace_with === undefined) return 'Error: "replace_with" is required for action "replace".';

  const requests = [{
    replaceAllText: {
      containsText: {
        text: input.find,
        matchCase: true,
      },
      replaceText: input.replace_with,
    },
  }];

  const response = await docsFetch(auth, `${DOCS_BASE}/${input.document_id}:batchUpdate`, {
    method: 'POST',
    body: JSON.stringify({ requests }),
  });

  if (!response.ok) {
    const text = await response.text();
    return `Error: Failed to replace text (${response.status}): ${text}`;
  }

  const result = await response.json() as BatchUpdateResponse;
  return `Text replaced in document ${input.document_id}. ${result.replies.length} operation(s) completed.`;
}
