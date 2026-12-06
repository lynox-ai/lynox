import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from 'vitest';
import { createDriveTool } from './google-drive.js';
import type { IAgent } from '../../types/index.js';
import type { GoogleAuth } from './google-auth.js';
import { FULL_SCOPES, SCOPES } from './google-auth.js';

vi.mock('node:dns/promises', () => ({
  default: { lookup: vi.fn(async () => dnsLookupStub()) },
}));

import { installPinnedFetchBridge, dnsLookupStub } from '../../../tests/helpers/pinned-fetch-bridge.js';
import { InputRequiredError } from '../../core/input-required.js';

// §3.8 moved this module's calls onto the connector egress surface, so they now
// go through the pinned transport instead of `globalThis.fetch`. The bridge
// hands them back to the stub these tests already install; the policy gate is
// NOT bypassed. See the helper for why this is adapted rather than rewritten.
let restorePinnedFetchBridge: (() => void) | undefined;
beforeAll(() => { restorePinnedFetchBridge = installPinnedFetchBridge(); });
afterAll(() => { restorePinnedFetchBridge?.(); });

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

// Default: a FULLY granted BYO connection. These tests exercise the tool's
// mechanics, not its scope gate — the gate has its own tests, which pass a
// narrow list explicitly. Before the per-action gate existed the default was
// `[]`, i.e. every one of these read paths ran on a connection that had
// granted nothing, which is precisely the hole this wave closes.
function createMockAuth(scopes: string[] = [...FULL_SCOPES], ownPair = true): GoogleAuth {
  return {
    getAccessToken: vi.fn().mockResolvedValue('mock-token'),
    hasScope: vi.fn().mockImplementation((s: string) => scopes.includes(s)),
    hasOwnClientPair: vi.fn().mockReturnValue(ownPair),
    usesServiceAccount: vi.fn().mockReturnValue(false),
  } as unknown as GoogleAuth;
}

function createMockAgent(promptAnswer?: string): IAgent {
  return {
    name: 'test',
    model: 'test-model',
    memory: null,
    tools: [],
    onStream: null,
    promptUser: promptAnswer !== undefined
      ? vi.fn().mockResolvedValue(promptAnswer)
      : undefined,
  } as unknown as IAgent;
}

describe('google_drive tool', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('search', () => {
    it('searches files and returns results', async () => {
      const auth = createMockAuth();
      const tool = createDriveTool(() => auth);

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          files: [
            { id: 'file1', name: 'Report.pdf', mimeType: 'application/pdf', modifiedTime: '2026-03-15T10:00:00Z', size: '1048576', webViewLink: 'https://drive.google.com/...' },
          ],
        }),
      });

      const result = await tool.handler({ action: 'search', query: 'name contains "Report"' }, createMockAgent());

      expect(result).toContain('Report.pdf');
      expect(result).toContain('file1');
      expect(result).toContain('1.0 MB');
    });

    it('requires query parameter', async () => {
      const auth = createMockAuth();
      const tool = createDriveTool(() => auth);
      const result = await tool.handler({ action: 'search' }, createMockAgent());
      expect(result).toContain('Error: "query" is required');
    });
  });

  describe('read', () => {
    it('exports Google Docs as text', async () => {
      const auth = createMockAuth();
      const tool = createDriveTool(() => auth);

      // Metadata
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          id: 'doc1',
          name: 'My Document',
          mimeType: 'application/vnd.google-apps.document',
        }),
      });
      // Export
      mockFetch.mockResolvedValueOnce({
        ok: true,
        text: async () => 'This is the document content.',
      });

      const result = await tool.handler({ action: 'read', file_id: 'Doc_0123456789' }, createMockAgent());

      expect(result).toContain('My Document');
      expect(result).toContain('This is the document content.');
    });

    it('downloads text files directly', async () => {
      const auth = createMockAuth();
      const tool = createDriveTool(() => auth);

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          id: 'file1',
          name: 'data.csv',
          mimeType: 'text/csv',
        }),
      });
      mockFetch.mockResolvedValueOnce({
        ok: true,
        headers: new Map([['content-type', 'text/csv']]),
        text: async () => 'name,age\nAlice,30',
      });

      const result = await tool.handler({ action: 'read', file_id: 'File_0123456789' }, createMockAgent());

      expect(result).toContain('data.csv');
      expect(result).toContain('name,age');
    });
  });

  describe('upload', () => {
    it('requires drive.file scope', async () => {
      const auth = createMockAuth([]);
      const tool = createDriveTool(() => auth);

      const result = await tool.handler({
        action: 'upload',
        file_name: 'test.txt',
        content: 'Hello',
      }, createMockAgent('confirm'));

      expect(result).toContain(SCOPES.DRIVE_FILE);
    });

    it('a confirmation nobody can answer ends the run — not a "Drive error" text the model reads', async () => {
      const auth = createMockAuth(['https://www.googleapis.com/auth/drive.file']);
      const tool = createDriveTool(() => auth);
      await expect(tool.handler({
        action: 'upload', file_name: 'test.txt', content: 'Hello World',
      }, { name: 'test', model: 'test-model', memory: null, tools: [], onStream: null, promptUser: vi.fn().mockRejectedValue(new InputRequiredError('Create it?')) } as unknown as IAgent)).rejects.toBeInstanceOf(InputRequiredError);
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('refuses to create a folder — disconnecting Google empties lynox-made backup folders', async () => {
      const auth = createMockAuth(['https://www.googleapis.com/auth/drive.file']);
      const tool = createDriveTool(() => auth);
      const result = await tool.handler({
        action: 'upload', file_name: 'lynox-backups', content: 'x',
        mime_type: 'application/vnd.google-apps.folder',
      }, createMockAgent('confirm'));
      expect(result).toBe('Error: "upload" cannot create folders.');
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('uploads file with confirmation', async () => {
      const auth = createMockAuth(['https://www.googleapis.com/auth/drive.file']);
      const tool = createDriveTool(() => auth);

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          id: 'uploaded1',
          name: 'test.txt',
          mimeType: 'text/plain',
        }),
      });

      const result = await tool.handler({
        action: 'upload',
        file_name: 'test.txt',
        content: 'Hello World',
      }, createMockAgent('confirm'));

      expect(result).toContain('File uploaded');
      expect(result).toContain('uploaded1');
    });

    it('declares Content-Transfer-Encoding: base64 for a binary upload and strips whitespace', async () => {
      const auth = createMockAuth(['https://www.googleapis.com/auth/drive.file']);
      const tool = createDriveTool(() => auth);

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ id: 'bin1', name: 'doc.pdf', mimeType: 'application/pdf' }),
      });

      await tool.handler({
        action: 'upload',
        file_name: 'doc.pdf',
        content: 'JVBE Ri0=', // base64 with a space to prove it gets stripped
        content_encoding: 'base64',
        mime_type: 'application/pdf',
      }, createMockAgent('confirm'));

      const body = String(mockFetch.mock.calls.at(-1)?.[1]?.body ?? '');
      expect(body).toContain('Content-Transfer-Encoding: base64');
      expect(body).toContain('Content-Type: application/pdf');
      expect(body).toContain('JVBERi0=');       // whitespace stripped
      expect(body).not.toContain('JVBE Ri0=');  // not the raw spaced form
    });

    it('strips a leading data-URI prefix from base64 content', async () => {
      const auth = createMockAuth(['https://www.googleapis.com/auth/drive.file']);
      const tool = createDriveTool(() => auth);

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ id: 'bin2', name: 'img.png', mimeType: 'image/png' }),
      });

      await tool.handler({
        action: 'upload',
        file_name: 'img.png',
        content: 'data:image/png;base64,iVBORw0KGgo=', // common model habit
        content_encoding: 'base64',
        mime_type: 'image/png',
      }, createMockAgent('confirm'));

      const body = String(mockFetch.mock.calls.at(-1)?.[1]?.body ?? '');
      expect(body).toContain('iVBORw0KGgo=');        // real base64 survives
      expect(body).not.toContain('data:image/png');  // the prefix is gone
    });

    it('does NOT add a transfer-encoding header for a normal text upload', async () => {
      const auth = createMockAuth(['https://www.googleapis.com/auth/drive.file']);
      const tool = createDriveTool(() => auth);

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ id: 't1', name: 't.txt', mimeType: 'text/plain' }),
      });

      await tool.handler({
        action: 'upload',
        file_name: 't.txt',
        content: 'Hello World',
      }, createMockAgent('confirm'));

      const body = String(mockFetch.mock.calls.at(-1)?.[1]?.body ?? '');
      expect(body).not.toContain('Content-Transfer-Encoding');
      expect(body).toContain('Hello World');
    });

    /**
     * ⚠ A TRIPWIRE, not a feature test. Drive converts an upload only when the file's type and the
     * type of the uploaded content differ (CSV content into a Google spreadsheet, say). Here both
     * come from the one `mime_type`, so an upload never becomes a spreadsheet, and its cells never
     * meet Google's formula reading past the Sheets formula question (measured: Google refuses the
     * spreadsheet type for such an upload with 400). Should the two ever be set apart, or a convert
     * switch be added, that question has to be put back in front of the upload.
     */
    it.each([
      ['a Google spreadsheet', 'application/vnd.google-apps.spreadsheet', undefined],
      ['CSV', 'text/csv', undefined],
      ['no type at all', undefined, undefined],
      ['base64 content as a Google spreadsheet', 'application/vnd.google-apps.spreadsheet', 'base64'],
      ['base64 content without a type', undefined, 'base64'],
    ] as const)('uploads %s with the same type for the file and for its content, and never asks Drive to convert', async (_label, mimeType, encoding) => {
      const fallback = encoding === 'base64' ? 'application/octet-stream' : 'text/plain';
      const auth = createMockAuth(['https://www.googleapis.com/auth/drive.file']);
      const tool = createDriveTool(() => auth);
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ id: 'u1', name: 'sheet', mimeType: mimeType ?? fallback }),
      });

      await tool.handler({
        action: 'upload',
        file_name: 'sheet',
        content: encoding === 'base64' ? Buffer.from('label,value\nplain,=1+1').toString('base64') : 'label,value\nplain,=1+1',
        ...(mimeType !== undefined ? { mime_type: mimeType } : {}),
        ...(encoding !== undefined ? { content_encoding: encoding } : {}),
      }, createMockAgent('confirm'));

      const upload = mockFetch.mock.calls.find(([u]) => String(u).includes('uploadType=multipart'));
      expect(upload, 'the upload request was not sent').toBeDefined();
      const [url, init] = upload!;
      expect(String(url)).not.toContain('convert');
      // Multipart: boundary, the metadata part's header, a blank line, the metadata, then the media part.
      const parts = String(init?.body ?? '').split('\r\n');
      const metadata = JSON.parse(parts[3]!) as { mimeType: string };
      const contentType = parts.find((line, i) => i > 4 && line.startsWith('Content-Type: '));
      expect(contentType).toBe(`Content-Type: ${metadata.mimeType}`);
      expect(metadata.mimeType).toBe(mimeType ?? fallback);
    });
  });

  describe('list', () => {
    it('lists folder contents', async () => {
      const auth = createMockAuth();
      const tool = createDriveTool(() => auth);

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          files: [
            { id: 'folder1', name: 'Documents', mimeType: 'application/vnd.google-apps.folder', modifiedTime: '2026-03-15T10:00:00Z' },
            { id: 'file1', name: 'notes.txt', mimeType: 'text/plain', modifiedTime: '2026-03-14T10:00:00Z', size: '1024' },
          ],
        }),
      });

      const result = await tool.handler({ action: 'list' }, createMockAgent());

      expect(result).toContain('[Folder]');
      expect(result).toContain('Documents');
      expect(result).toContain('notes.txt');
    });
  });

  describe('share', () => {
    it('requires full Drive scope', async () => {
      const auth = createMockAuth([]);
      const tool = createDriveTool(() => auth);

      const result = await tool.handler({
        action: 'share',
        file_id: 'file1',
        email: 'user@example.com',
      }, createMockAgent('confirm'));

      // `share` must NOT be admitted by drive.file — see ACTION_SCOPES.
      expect(result).toContain(SCOPES.DRIVE);
      expect(result).not.toContain(SCOPES.DRIVE_FILE);
    });
  });

  describe('tool definition', () => {
    it('has correct name and schema', () => {
      const auth = createMockAuth();
      const tool = createDriveTool(() => auth);

      expect(tool.definition.name).toBe('google_drive');
      expect(tool.definition.input_schema.required).toEqual(['action']);
    });
  });
  describe('an ID put into the address or the query as given', () => {
    it('read and share send nothing for a file ID that is not bare', async () => {
      const auth = createMockAuth();
      const tool = createDriveTool(() => auth);
      for (const fileId of ['./File_0123456789', 'x/../File_0123456789', 'File_0123456789?alt=media', 'File_0123456789/permissions', 'short']) {
        expect(await tool.handler({ action: 'read', file_id: fileId }, createMockAgent()), fileId)
          .toBe('Error: "file_id" must be a bare Google file ID (letters, digits, _ and -). Nothing was read.');
        expect(await tool.handler({ action: 'share', file_id: fileId, email: 'user@example.com' }, createMockAgent('confirm')), fileId)
          .toBe('Error: "file_id" must be a bare Google file ID (letters, digits, _ and -). Nothing was shared.');
      }
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('list sends nothing for a folder ID that would end its quotes, and still takes root', async () => {
      const auth = createMockAuth();
      const tool = createDriveTool(() => auth);
      expect(await tool.handler({ action: 'list', folder_id: "Folder_0123456789' or name contains '" }, createMockAgent()))
        .toBe('Error: "folder_id" must be a bare Google folder ID (letters, digits, _ and -) or "root". Nothing was listed.');
      expect(mockFetch).not.toHaveBeenCalled();
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ files: [] }) });
      await tool.handler({ action: 'list', folder_id: 'root' }, createMockAgent());
      expect(new URL(String(mockFetch.mock.calls[0]?.[0])).searchParams.get('q')).toBe("trashed = false and 'root' in parents");
    });
  });

  describe('move', () => {
    it('sends nothing for an ID that is not bare: a path or a query in file_id or target_folder_id', async () => {
      const auth = createMockAuth();
      const tool = createDriveTool(() => auth);
      for (const [fileId, folderId, field] of [
        ['./File_0123456789', 'Destination_0123456789', 'file_id'],
        ['x/../File_0123456789', 'Destination_0123456789', 'file_id'],
        ['File_0123456789?fields=*', 'Destination_0123456789', 'file_id'],
        ['File_0123456789', 'Destination_0123456789?addParents=x', 'target_folder_id'],
        ['File_0123456789', '../Destination_0123456789', 'target_folder_id'],
        // `root` names a folder, never a file: only the target may be it.
        ['root', 'Destination_0123456789', 'file_id'],
        ['File_0123456789', 'root?addParents=x', 'target_folder_id'],
      ] as const) {
        const result = await tool.handler({ action: 'move', file_id: fileId, target_folder_id: folderId }, createMockAgent('confirm'));
        expect(result, `${fileId} ${folderId}`).toBe(`Error: "${field}" must be a bare Google file ID (letters, digits, _ and -). Nothing was moved.`);
      }
      expect(mockFetch).not.toHaveBeenCalled();
    });

    // Register row 828: the read before the move can come back without `parents`. A PATCH with
    // only `addParents` is then not a move, so the tool must stop before it.
    it.each([
      ['no parents field', {}],
      ['an empty list', { parents: [] }],
      ['only empty ids', { parents: [''] }],
      ['non-string ids', { parents: [null, 123] }],
      ['parents that is not a list', { parents: 'src' }],
    ])('sends no PATCH and says why when the read returns %s', async (_label, meta) => {
      const auth = createMockAuth();
      const tool = createDriveTool(() => auth);
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => meta });

      const result = await tool.handler({ action: 'move', file_id: 'File_0123456789', target_folder_id: 'Destination_0123456789' }, createMockAgent('confirm'));

      expect(result).toMatch(/did not say which folder this file is in now/);
      expect(result).toMatch(/Nothing was changed/);
      expect(result).toMatch(/tell the user to move it in Drive itself/);
      const patches = mockFetch.mock.calls.filter((c) => (c[1] as RequestInit | undefined)?.method === 'PATCH');
      expect(patches).toHaveLength(0);
    });

    it('moves a file whose read names its folder, removing that folder', async () => {
      const auth = createMockAuth();
      const tool = createDriveTool(() => auth);
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ parents: ['src'] }) });
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'f1', name: 'Plan.pdf', parents: ['dst'] }) });

      const result = await tool.handler({ action: 'move', file_id: 'File_0123456789', target_folder_id: 'Destination_0123456789' }, createMockAgent('confirm'));

      expect(result).toBe('File "Plan.pdf" moved to folder Destination_0123456789.');
      const patch = mockFetch.mock.calls.find((c) => (c[1] as RequestInit | undefined)?.method === 'PATCH');
      expect(patch).toBeDefined();
      const url = new URL(String(patch![0]));
      expect(url.searchParams.get('addParents')).toBe('Destination_0123456789');
      expect(url.searchParams.get('removeParents')).toBe('src');
    });
  });
});
