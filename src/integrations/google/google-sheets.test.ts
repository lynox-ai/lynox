import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from 'vitest';
import { createSheetsTool } from './google-sheets.js';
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

describe('google_sheets tool', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('read', () => {
    it('reads range and returns markdown table', async () => {
      const auth = createMockAuth();
      const tool = createSheetsTool(() => auth);

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          range: 'Sheet1!A1:C3',
          majorDimension: 'ROWS',
          values: [
            ['Name', 'Age', 'City'],
            ['Alice', '30', 'Berlin'],
            ['Bob', '25', 'Munich'],
          ],
        }),
      });

      const result = await tool.handler({
        action: 'read',
        spreadsheet_id: 'Test_sheet_0123',
        range: 'Sheet1!A1:C3',
      }, createMockAgent());

      expect(result).toContain('Sheet1!A1:C3');
      expect(result).toContain('Name');
      expect(result).toContain('Alice');
      expect(result).toContain('Bob');
      expect(result).toContain('|');
      expect(result).toContain('---');
    });

    it('handles empty range', async () => {
      const auth = createMockAuth();
      const tool = createSheetsTool(() => auth);

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          range: 'Sheet1!A1:A1',
          majorDimension: 'ROWS',
          values: [],
        }),
      });

      const result = await tool.handler({
        action: 'read',
        spreadsheet_id: 'Test_sheet_0123',
        range: 'Sheet1!A1:A1',
      }, createMockAgent());

      expect(result).toContain('empty');
    });

    it('requires spreadsheet_id and range', async () => {
      const auth = createMockAuth();
      const tool = createSheetsTool(() => auth);

      let result = await tool.handler({ action: 'read' }, createMockAgent());
      expect(result).toContain('spreadsheet_id');

      result = await tool.handler({ action: 'read', spreadsheet_id: 'Sheet_0123456789' }, createMockAgent());
      expect(result).toContain('range');
    });
  });

  describe('write', () => {
    it('requires write scope', async () => {
      const auth = createMockAuth([]); // No write scope
      const tool = createSheetsTool(() => auth);

      const result = await tool.handler({
        action: 'write',
        spreadsheet_id: 'Test-id_0123456789',
        range: 'A1:B2',
        values: [['a', 'b']],
      }, createMockAgent('confirm'));

      // Names the missing scope by value, not the prose around it: the
      // refusal is prompt surface and the model needs the identifier.
      expect(result).toContain(SCOPES.SHEETS);
      expect(result).toContain('Settings → Channels → Google');
    });

    it('writes data with confirmation', async () => {
      const auth = createMockAuth(['https://www.googleapis.com/auth/spreadsheets']);
      const tool = createSheetsTool(() => auth);

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          updatedRange: 'Sheet1!A1:B2',
          updatedRows: 2,
          updatedColumns: 2,
          updatedCells: 4,
        }),
      });

      const result = await tool.handler({
        action: 'write',
        spreadsheet_id: 'Test-id_0123456789',
        range: 'A1:B2',
        values: [['Name', 'Score'], ['Alice', '100']],
      }, createMockAgent('confirm'));

      expect(result).toContain('Data written successfully');
      expect(result).toContain('Cells: 4');
    });

    it('a confirmation nobody can answer ends the run — not a "Sheets error" text the model reads', async () => {
      const auth = createMockAuth(['https://www.googleapis.com/auth/spreadsheets']);
      const tool = createSheetsTool(() => auth);
      await expect(tool.handler({
        action: 'write', spreadsheet_id: 'Id_0123456789', range: 'A1', values: [['x']],
      }, { name: 'test', model: 'test-model', memory: null, tools: [], onStream: null, promptUser: vi.fn().mockRejectedValue(new InputRequiredError('Create it?')) } as unknown as IAgent)).rejects.toBeInstanceOf(InputRequiredError);
    });

    it('cancels on user decline', async () => {
      const auth = createMockAuth(['https://www.googleapis.com/auth/spreadsheets']);
      const tool = createSheetsTool(() => auth);

      const result = await tool.handler({
        action: 'write',
        spreadsheet_id: 'Id_0123456789',
        range: 'A1',
        values: [['x']],
      }, createMockAgent('cancel'));

      expect(result).toBe('Action cancelled by user.');
    });
  });

  // `format` forwards raw :batchUpdate requests (deleteSheet / deleteRange /
  // updateCells) — arbitrary spreadsheet mutation. It must be confirmed +
  // destructive-flagged like write/append, not run silently.
  describe('format (destructive gate)', () => {
    const FORMAT_REQ = [{ deleteSheet: { sheetId: 0 } }];

    it('is flagged destructive to the permission guard', () => {
      const tool = createSheetsTool(() => createMockAuth(['https://www.googleapis.com/auth/spreadsheets']));
      expect(tool.destructive?.check?.({ action: 'format', spreadsheet_id: 'Id_0123456789', format_requests: FORMAT_REQ })).toBe('format');
    });

    it('fail-safe blocks format when no interactive prompt is available', async () => {
      const auth = createMockAuth(['https://www.googleapis.com/auth/spreadsheets']);
      const tool = createSheetsTool(() => auth);
      const result = await tool.handler({
        action: 'format', spreadsheet_id: 'Id_0123456789', format_requests: FORMAT_REQ,
      }, createMockAgent()); // no promptUser → autonomous/background
      expect(result).toContain('requires user confirmation');
      expect(mockFetch).not.toHaveBeenCalled(); // never reached the batchUpdate
    });

    it('cancels format on user decline', async () => {
      const auth = createMockAuth(['https://www.googleapis.com/auth/spreadsheets']);
      const tool = createSheetsTool(() => auth);
      const result = await tool.handler({
        action: 'format', spreadsheet_id: 'Id_0123456789', format_requests: FORMAT_REQ,
      }, createMockAgent('cancel'));
      expect(result).toBe('Action cancelled by user.');
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('proceeds with format after explicit confirmation', async () => {
      const auth = createMockAuth(['https://www.googleapis.com/auth/spreadsheets']);
      const tool = createSheetsTool(() => auth);
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ replies: [{}] }) });
      const result = await tool.handler({
        action: 'format', spreadsheet_id: 'Id_0123456789', format_requests: FORMAT_REQ,
      }, createMockAgent('confirm'));
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(result).not.toContain('cancelled');
    });
  });

  describe('append', () => {
    it('appends rows with confirmation', async () => {
      const auth = createMockAuth(['https://www.googleapis.com/auth/spreadsheets']);
      const tool = createSheetsTool(() => auth);

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          updates: {
            updatedRange: 'Sheet1!A4:B4',
            updatedRows: 1,
            updatedCells: 2,
          },
        }),
      });

      const result = await tool.handler({
        action: 'append',
        spreadsheet_id: 'Test-id_0123456789',
        range: 'Sheet1!A:B',
        values: [['Charlie', '35']],
      }, createMockAgent('confirm'));

      expect(result).toContain('Data appended');
      expect(result).toContain('Rows added: 1');
    });
  });

  describe('create', () => {
    it('creates new spreadsheet', async () => {
      const auth = createMockAuth(['https://www.googleapis.com/auth/spreadsheets']);
      const tool = createSheetsTool(() => auth);

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          spreadsheetId: 'new-id',
          spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/new-id',
          properties: { title: 'Test Sheet' },
        }),
      });

      const result = await tool.handler({
        action: 'create',
        title: 'Test Sheet',
        sheet_names: ['Data', 'Summary'],
      }, createMockAgent());

      expect(result).toContain('Spreadsheet created');
      expect(result).toContain('Test Sheet');
      expect(result).toContain('new-id');
    });
  });

  describe('list', () => {
    it('lists spreadsheets from Drive', async () => {
      const auth = createMockAuth();
      const tool = createSheetsTool(() => auth);

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          files: [
            { id: 'sheet1', name: 'Budget 2026', modifiedTime: '2026-03-15T10:00:00Z', webViewLink: 'https://docs.google.com/...' },
          ],
        }),
      });

      const result = await tool.handler({ action: 'list' }, createMockAgent());

      expect(result).toContain('Budget 2026');
      expect(result).toContain('sheet1');
    });
  });

  describe('tool definition', () => {
    it('has correct name and schema', () => {
      const auth = createMockAuth();
      const tool = createSheetsTool(() => auth);

      expect(tool.definition.name).toBe('google_sheets');
      expect(tool.definition.input_schema.required).toEqual(['action']);
    });
  });
});
