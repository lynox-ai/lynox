import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';

// A child whose 'exit' comes before the last message is still possible: the IPC channel can hold
// the end of a long answer when the process has already ended. The reader has to wait for
// 'close', which comes after the channel delivered everything.
type Order = Array<'exit' | 'message' | 'close'>;
const plan: { order: Order } = { order: [] };

const answer = { ok: true, result: { format: 'pdf', text: 'the whole answer', truncated: false, omittedChars: 0 } };

vi.mock('node:child_process', async (importActual) => {
	const actual = await importActual<typeof import('node:child_process')>();
	return {
		...actual,
		fork: () => {
			const child = new EventEmitter() as EventEmitter & {
				pid: number | undefined;
				exitCode: number | null;
				signalCode: NodeJS.Signals | null;
				kill: () => boolean;
				send: (msg: unknown, cb: (err: Error | null) => void) => boolean;
			};
			child.pid = undefined;
			child.exitCode = null;
			child.signalCode = null;
			child.kill = () => true;
			child.send = (_msg, cb) => {
				cb(null);
				setImmediate(() => {
					for (const event of plan.order) {
						if (event === 'exit') { child.exitCode = 0; child.emit('exit', 0, null); }
						if (event === 'message') child.emit('message', answer);
						if (event === 'close') child.emit('close', 0, null);
					}
				});
				return true;
			};
			return child;
		},
	};
});

const { DOCUMENT_READER, extractDocumentText } = await import('./document-extract.js');
DOCUMENT_READER.entry = { path: '/nonexistent/reader.mjs', execArgv: [] };

const read = () => extractDocumentText(Buffer.from('%PDF-1.4 close order', 'latin1'), 'x.pdf');

describe('the reader waits for the channel, not for the process', () => {
	it('keeps an answer that arrives after the process has ended', async () => {
		plan.order = ['exit', 'message', 'close'];
		await expect(read()).resolves.toMatchObject({ format: 'pdf', text: 'the whole answer' });
	});

	it('still says the reader ended without an answer when none came before close', async () => {
		plan.order = ['exit', 'close'];
		await expect(read()).rejects.toThrow('the document reader ended without an answer');
	});
});
