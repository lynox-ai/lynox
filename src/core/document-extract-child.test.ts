import { afterEach, describe, expect, it, vi } from 'vitest';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

	it('starts the process with the signal debugger off, first', async () => {
		DOCUMENT_READER.entry = MODES;
		const err = await read('argv').catch((e: unknown) => e as Error);
		expect(JSON.parse(err.message)).toEqual(['--disable-sigusr1', `--max-old-space-size=${String(DOCUMENT_READER.heapMb)}`]);
	});

	it('leaves the signal debugger flag out where this Node does not know it', async () => {
		DOCUMENT_READER.entry = MODES;
		// A Node before 22.14, which would refuse the flag and so never start the reader.
		DOCUMENT_READER.nodeAccepts = (flag) => flag !== '--disable-sigusr1';
		const err = await read('argv').catch((e: unknown) => e as Error);
		expect(JSON.parse(err.message)).toEqual([`--max-old-space-size=${String(DOCUMENT_READER.heapMb)}`]);
	});

	it('answers a reader that cannot be started as unreadable, and frees its place', async () => {
		// A path that is no string: fork throws before any process exists.
		DOCUMENT_READER.entry = { path: 42 as unknown as string, execArgv: [] };
		DOCUMENT_READER.maxChildren = 1;
		await expect(read('x')).rejects.toMatchObject({ name: 'DocumentExtractError', message: 'the document reader could not start' });
		DOCUMENT_READER.entry = MODES;
		DOCUMENT_READER.slotWaitMs = 200;
		await expect(read('after')).resolves.toMatchObject({ text: 'after' });
	});

	it('ends the reader when the engine\'s channel to it closes', async () => {
		const child = fork(fileURLToPath(new URL('./document-extract-child.ts', import.meta.url)), [], {
			env: { PATH: process.env['PATH'] ?? '' },
			execArgv: ['--import', 'tsx', '--import', fileURLToPath(new URL('../../tests/fixtures/keep-alive.mjs', import.meta.url))],
			stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
		});
		try {
			// The preload says when the reader's own handler is in place; a reader without one never says so.
			const ready = await Promise.race([
				new Promise<'ready'>((resolve) => { child.once('message', () => { resolve('ready'); }); }),
				new Promise<'never ready'>((r) => setTimeout(() => { r('never ready'); }, 15_000)),
			]);
			expect(ready).toBe('ready');
			const closed = new Promise<number | null>((resolve) => { child.once('exit', (code) => { resolve(code); }); });
			child.disconnect();
			const code = await Promise.race([closed, new Promise<'alive'>((r) => setTimeout(() => { r('alive'); }, 5_000))]);
			expect(code).toBe(0);
		} finally {
			if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
		}
	}, 30_000);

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

const alive = (pid: number): boolean => {
	try { process.kill(pid, 0); return true; } catch { return false; }
};
const until = async (cond: () => boolean, ms: number): Promise<boolean> => {
	const end = Date.now() + ms;
	while (Date.now() < end) { if (cond()) return true; await new Promise((r) => setTimeout(r, 20)); }
	return cond();
};

describe('the limits of a document read', () => {
	it('ends a read past the time limit, and the next read is answered', async () => {
		DOCUMENT_READER.entry = MODES;
		DOCUMENT_READER.timeoutMs = 500;
		const started = Date.now();
		await expect(read('hang')).rejects.toMatchObject({ name: 'DocumentExtractError', reason: 'limit' });
		expect(Date.now() - started).toBeLessThan(5_000);
		await expect(read('after')).resolves.toMatchObject({ text: 'after' });
	});

	it('ends the process itself at the time limit, not only the wait', async () => {
		DOCUMENT_READER.entry = MODES;
		DOCUMENT_READER.timeoutMs = 800;
		const dir = mkdtempSync(join(tmpdir(), 'doc-reader-'));
		try {
			const pidFile = join(dir, 'pid');
			const ended = read(`hang-pid:${pidFile}`).catch((e: unknown) => e);
			expect(await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8') !== '', 5_000)).toBe(true);
			const pid = Number(readFileSync(pidFile, 'utf8'));
			expect(alive(pid)).toBe(true);
			expect(await ended).toMatchObject({ reason: 'limit' });
			expect(await until(() => !alive(pid), 2_000), 'the process is gone').toBe(true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('answers a heap past its limit as the limit', async () => {
		DOCUMENT_READER.entry = MODES;
		DOCUMENT_READER.heapMb = 32;
		DOCUMENT_READER.rssMaxBytes = 4 * 1024 * 1024 * 1024;
		DOCUMENT_READER.timeoutMs = 20_000;
		await expect(read('heap')).rejects.toMatchObject({ name: 'DocumentExtractError', reason: 'limit' });
	});

	it('takes a long answer whole, however soon the process ends after sending it', async () => {
		DOCUMENT_READER.entry = MODES;
		for (let i = 0; i < 5; i++) {
			const r = await read('long-valid');
			expect(r?.text).toHaveLength(199_000);
		}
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
