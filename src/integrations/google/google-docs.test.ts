import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from 'vitest';
import { createDocsTool } from './google-docs.js';
import type { IAgent } from '../../types/index.js';
import type { GoogleAuth } from './google-auth.js';
import { FULL_SCOPES, SCOPES } from './google-auth.js';

vi.mock('node:dns/promises', () => ({
  default: { lookup: vi.fn(async () => dnsLookupStub()) },
}));

import { installPinnedFetchBridge, dnsLookupStub } from '../../../tests/helpers/pinned-fetch-bridge.js';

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

describe('google_docs tool', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('read', () => {
    it('reads document and converts to markdown', async () => {
      const auth = createMockAuth();
      const tool = createDocsTool(() => auth);

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          documentId: 'Doc1_0123456789',
          title: 'My Document',
          body: {
            content: [
              {
                startIndex: 0,
                endIndex: 1,
                sectionBreak: {},
              },
              {
                startIndex: 1,
                endIndex: 14,
                paragraph: {
                  elements: [{
                    startIndex: 1,
                    endIndex: 14,
                    textRun: { content: 'Hello World\n' },
                  }],
                  paragraphStyle: { namedStyleType: 'HEADING_1' },
                },
              },
              {
                startIndex: 14,
                endIndex: 30,
                paragraph: {
                  elements: [{
                    startIndex: 14,
                    endIndex: 30,
                    textRun: { content: 'Some content\n' },
                  }],
                  paragraphStyle: { namedStyleType: 'NORMAL_TEXT' },
                },
              },
            ],
          },
        }),
      });

      const result = await tool.handler({ action: 'read', document_id: 'Doc_0123456789' }, createMockAgent());

      expect(result).toContain('My Document');
      expect(result).toContain('# Hello World');
      expect(result).toContain('Some content');
    });

    it('requires document_id', async () => {
      const auth = createMockAuth();
      const tool = createDocsTool(() => auth);
      const result = await tool.handler({ action: 'read' }, createMockAgent());
      expect(result).toContain('"document_id" is required');
    });
  });

  describe('create', () => {
    it('requires write scope', async () => {
      const auth = createMockAuth([]);
      const tool = createDocsTool(() => auth);

      const result = await tool.handler({
        action: 'create',
        title: 'Test',
        content: 'Hello',
      }, createMockAgent('Yes'));

      expect(result).toContain(SCOPES.DOCS);
    });

    it('creates document via Drive HTML upload', async () => {
      const auth = createMockAuth(['https://www.googleapis.com/auth/documents']);
      const tool = createDocsTool(() => auth);

      // Drive multipart upload
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ id: 'new-doc', name: 'Test Document' }),
      });

      const result = await tool.handler({
        action: 'create',
        title: 'Test Document',
        content: '# Heading\n\nSome text',
      }, createMockAgent('Yes'));

      expect(result).toContain('Document created');
      expect(result).toContain('new-doc');
      expect(result).toContain('https://docs.google.com/document/d/new-doc/edit');

      // Verify Drive upload was called with multipart/related
      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('upload/drive/v3/files'),
        expect.objectContaining({ method: 'POST' }),
      );
    });
  });

  describe('append', () => {
    it('appends text to existing document', async () => {
      const auth = createMockAuth(['https://www.googleapis.com/auth/documents']);
      const tool = createDocsTool(() => auth);

      // Read doc for end index
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          documentId: 'Doc1_0123456789',
          title: 'Existing Doc',
          body: {
            content: [{
              startIndex: 0,
              endIndex: 50,
              paragraph: {
                elements: [{ startIndex: 0, endIndex: 50, textRun: { content: 'Existing content\n' } }],
              },
            }],
          },
        }),
      });
      // batchUpdate
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ documentId: 'Doc1_0123456789', replies: [] }),
      });

      const result = await tool.handler({
        action: 'append',
        document_id: 'Doc1_0123456789',
        content: 'New appended text',
      }, createMockAgent());

      expect(result).toContain('Content appended');
      expect(result).toContain('Existing Doc');
    });
  });

  describe('replace', () => {
    it('replaces text with confirmation', async () => {
      const auth = createMockAuth(['https://www.googleapis.com/auth/documents']);
      const tool = createDocsTool(() => auth);

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          documentId: 'Doc1_0123456789',
          replies: [{}],
        }),
      });

      const result = await tool.handler({
        action: 'replace',
        document_id: 'Doc1_0123456789',
        find: 'old text',
        replace_with: 'new text',
      }, createMockAgent('Yes'));

      expect(result).toContain('Text replaced');
    });

    it('requires find and replace_with', async () => {
      const auth = createMockAuth(['https://www.googleapis.com/auth/documents']);
      const tool = createDocsTool(() => auth);

      let result = await tool.handler({
        action: 'replace',
        document_id: 'Doc1_0123456789',
      }, createMockAgent('Yes'));
      expect(result).toContain('"find" is required');

      result = await tool.handler({
        action: 'replace',
        document_id: 'Doc1_0123456789',
        find: 'something',
      }, createMockAgent('Yes'));
      expect(result).toContain('"replace_with" is required');
    });
  });

  // The handler holds the check itself, for a call that reaches it without the agent's
  // `refusesUnasked`: nothing is read or written under an ID that is not a bare file ID.
  describe('an ID that is not a bare file ID, called straight', () => {
    it.each([
      ['append', { action: 'append' as const, document_id: '../Other_0123456789', content: 'x' }],
      ['replace', { action: 'replace' as const, document_id: 'Doc1_0123456789?x=1', find: 'a', replace_with: 'b' }],
    ])('%s refuses it and sends nothing', async (_name, input) => {
      const tool = createDocsTool(() => createMockAuth());
      const result = await tool.handler(input, createMockAgent('Allow'));
      expect(result).toMatch(/^Not written: the document ID of this call is not a bare Google file ID/);
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });

  describe('tool definition', () => {
    it('has correct name and schema', () => {
      const auth = createMockAuth();
      const tool = createDocsTool(() => auth);

      expect(tool.definition.name).toBe('google_docs');
      expect(tool.definition.input_schema.required).toEqual(['action']);
    });
  });

  describe('destructive guard', () => {
    it('gates every write action (append included) but not read', () => {
      const auth = createMockAuth();
      const tool = createDocsTool(() => auth);
      const check = tool.destructive?.check;
      expect(check).toBeDefined();
      // append mutates the doc — it must fire the "modifies external data"
      // prompt / autonomous block, same as create/replace.
      expect(check?.({ action: 'append' })).toBe('append');
      expect(check?.({ action: 'create' })).toBe('create');
      expect(check?.({ action: 'replace' })).toBe('replace');
      expect(check?.({ action: 'read' })).toBeNull();
    });
  });
});
