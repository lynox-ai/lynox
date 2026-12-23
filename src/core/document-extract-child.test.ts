import { afterEach, describe, expect, it, vi } from 'vitest';
import { fileURLToPath } from 'node:url';
import {
	DOCUMENT_READER,
	DocumentBusyError,
	DocumentExtractError,
	extractDocumentText,
} from './document-extract.js';
import { buildDocx, buildPdf } from '../../tests/fixtures/minimal-documents.js';

// The engine never parses a document itself: were it to, these would throw where it does.
vi.mock('unpdf', () => ({
	getDocumentProxy: () => { throw new Error('parsed in the engine process'); },
	extractText: () => { throw new Error('parsed in the engine process'); },
}));
vi.mock('mammoth', () => ({
	default: { extractRawText: () => { throw new Error('parsed in the engine process'); } },
}));

const MODES = { path: fileURLToPath(new URL('../../tests/fixtures/document-reader-modes.mjs', import.meta.url)), execArgv: [] };
const saved = { ...DOCUMENT_READER };
const mode = (name: string): Buffer => Buffer.from(`%PDF-${name}`, 'latin1');
const read = (name: string) => extractDocumentText(mode(name), 'x.pdf');

afterEach(() => { Object.assign(DOCUMENT_READER, saved); });

describe('a document is read in a process of its own', () => {
	it('reads a PDF and a Word file there, with the engine parsing nothing', async () => {
		expect(await extractDocumentText(buildPdf('Quarterly summary'), 'r.pdf')).toMatchObject({ format: 'pdf', text: expect.stringContaining('Quarterly summary') });
		expect(await extractDocumentText(buildDocx('A short memo'), 'm.docx')).toMatchObject({ format: 'docx', text: expect.stringContaining('A short memo') });
	});

	it('runs in another process than the engine', async () => {
		DOCUMENT_READER.entry = MODES;
		const err = await read('pid').catch((e: unknown) => e);
		expect(err).toBeInstanceOf(DocumentExtractError);
		expect(Number((err as Error).message)).toBeGreaterThan(0);
		expect(Number((err as Error).message)).not.toBe(process.pid);
	});

	it('gives the process none of the engine\'s environment', async () => {
		DOCUMENT_READER.entry = MODES;
		process.env['LYNOX_DOCUMENT_READER_PROBE'] = 'secret';
		try {
			await expect(read('env')).rejects.toThrow(/^\["PATH"\]$/);
		} finally {
			delete process.env['LYNOX_DOCUMENT_READER_PROBE'];
		}
	});
});

describe('the limits of a document read', () => {
	it('ends a read past the time limit, and the next read is answered', async () => {
		DOCUMENT_READER.entry = MODES;
		DOCUMENT_READER.timeoutMs = 500;
		const started = Date.now();
		await expect(read('hang')).rejects.toMatchObject({ name: 'DocumentExtractError', reason: 'limit' });
		expect(Date.now() - started).toBeLessThan(5_000);
		await expect(read('after')).resolves.toMatchObject({ text: 'after' });
	});

	it.runIf(process.platform === 'linux')('ends a read past the memory limit, buffers included', async () => {
		DOCUMENT_READER.entry = MODES;
		DOCUMENT_READER.rssMaxBytes = 256 * 1024 * 1024;
		DOCUMENT_READER.timeoutMs = 20_000;
		const started = Date.now();
		await expect(read('hog')).rejects.toMatchObject({ name: 'DocumentExtractError', reason: 'limit' });
		expect(Date.now() - started).toBeLessThan(15_000);
		await expect(read('after')).resolves.toMatchObject({ text: 'after' });
	});

	it('answers a process that ends without an answer as unreadable', async () => {
		DOCUMENT_READER.entry = MODES;
		await expect(read('exit')).rejects.toMatchObject({ name: 'DocumentExtractError', reason: 'unreadable' });
	});

	it('takes from the process only a result of the format asked for, within the cap', async () => {
		DOCUMENT_READER.entry = MODES;
		await expect(read('other-format')).rejects.toThrow('the document reader gave no usable answer');
		await expect(read('long-text')).rejects.toThrow('the document reader gave no usable answer');
		const err = await read('control-message').catch((e: unknown) => e as Error);
		expect(err.message).toMatch(/^a b cd+$/);
		expect(err.message).toHaveLength(300);
	});

	it('reads at most two documents at once; a third waits for a place, and past the wait is refused', async () => {
		DOCUMENT_READER.entry = MODES;
		DOCUMENT_READER.timeoutMs = 1_500;
		DOCUMENT_READER.slotWaitMs = 300;
		const first = read('hang').catch((e: unknown) => e);
		const second = read('hang').catch((e: unknown) => e);
		await expect(read('third')).rejects.toBeInstanceOf(DocumentBusyError);
		expect(await first).toMatchObject({ reason: 'limit' });
		expect(await second).toMatchObject({ reason: 'limit' });
		// The places are free again.
		await expect(read('fourth')).resolves.toMatchObject({ text: 'fourth' });
	});

	it('gives a waiting document the place a read frees', async () => {
		DOCUMENT_READER.entry = MODES;
		DOCUMENT_READER.timeoutMs = 400;
		DOCUMENT_READER.slotWaitMs = 5_000;
		const first = read('hang').catch((e: unknown) => e);
		const second = read('hang').catch((e: unknown) => e);
		await expect(read('third')).resolves.toMatchObject({ text: 'third' });
		await Promise.all([first, second]);
	});

	it('refuses at once when the waiting line is full', async () => {
		DOCUMENT_READER.entry = MODES;
		DOCUMENT_READER.timeoutMs = 800;
		DOCUMENT_READER.maxWaiters = 0;
		const first = read('hang').catch((e: unknown) => e);
		const second = read('hang').catch((e: unknown) => e);
		const started = Date.now();
		await expect(read('third')).rejects.toBeInstanceOf(DocumentBusyError);
		expect(Date.now() - started).toBeLessThan(400);
		await Promise.all([first, second]);
	});
});
