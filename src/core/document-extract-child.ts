/**
 * The process that reads one uploaded document (see `extractDocumentText` in
 * document-extract.ts). It takes one message `{ format, data }` over IPC, answers
 * `{ ok: true, result }` or `{ ok: false, message }`, and exits. It is started with
 * an empty environment and a heap limit; the engine ends it past its time or
 * memory limit.
 */
import { DocumentExtractError, type ExtractableFormat } from './document-extract.js';
import { parseDocument } from './document-parse.js';

function answer(message: unknown): void {
	if (process.send) process.send(message, () => { process.exit(0); });
	else process.exit(0);
}

// run-group-starter: this is the reader's own short-lived process, with no run group in it.
process.once('disconnect', () => { process.exit(0); });

process.once('message', (raw: unknown) => {
	const msg = raw as { format?: unknown; data?: unknown } | null;
	const format = msg?.format;
	const data = msg?.data;
	if ((format !== 'pdf' && format !== 'docx') || !(data instanceof Uint8Array)) {
		answer({ ok: false, message: 'invalid request' });
		return;
	}
	parseDocument(format as ExtractableFormat, Buffer.from(data.buffer, data.byteOffset, data.byteLength)).then(
		(result) => { answer({ ok: true, result }); },
		(err: unknown) => {
			answer({ ok: false, message: err instanceof DocumentExtractError ? err.message : 'parse failed' });
		},
	);
});
