/**
 * Server-side text extraction for uploaded documents (U1).
 *
 * Chat uploads of PDF / Word files used to be rejected with a 415 ("inline text
 * extraction isn't supported yet") because the bytes are binary. This module
 * extracts their text so the agent can actually read them. Spreadsheets / slides
 * (.xlsx / .pptx) and scanned/image-only PDFs are out of scope for v1 and still
 * fall through to the caller's existing handling.
 *
 * Libraries: `unpdf` (a serverless/Node build of Mozilla's pdf.js) for PDF,
 * `mammoth` for DOCX. Neither runs in the engine: each document is read in a
 * short-lived child process (`document-extract-child.ts`, parse in
 * `document-parse.ts`) with an empty environment, a heap limit, a time limit and,
 * on Linux, a limit on its resident memory. Past a limit the child is killed and
 * the engine answers the upload with an error.
 *
 * What this contains is resources and crashes: a document that hangs, exhausts memory or
 * crashes its parser ends with the child, and the engine keeps answering. It is not a
 * security boundary. The child runs as the engine's user, with its files, its network and
 * the right to signal it; a parser that runs code of the document's choosing can reach all
 * of that. The empty environment only keeps a parser from echoing the engine's settings by
 * accident.
 */
import { fork } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { SIGNAL_DEBUGGER_OFF } from './signal-debugger.js';

export type ExtractableFormat = 'pdf' | 'docx';

export interface DocumentExtractResult {
	format: ExtractableFormat;
	text: string;
	/** True when the extracted text was capped at MAX_EXTRACTED_CHARS. */
	truncated: boolean;
	/** Characters of the document's text that the cap dropped; 0 when `truncated` is false. */
	omittedChars: number;
}

/**
 * Raised when a recognized format (PDF/DOCX) cannot be read: corrupt, encrypted or
 * image-only (`unreadable`), or its reading passed the time or memory limit (`limit`).
 */
export class DocumentExtractError extends Error {
	constructor(
		readonly format: ExtractableFormat,
		message: string,
		readonly reason: 'unreadable' | 'limit' = 'unreadable',
	) {
		super(message);
		this.name = 'DocumentExtractError';
	}
}

/** Raised when every reader is busy and no place came free in time: the upload may be sent again. */
export class DocumentBusyError extends Error {
	constructor() {
		super('other documents are being read right now');
		this.name = 'DocumentBusyError';
	}
}

const PDF_MAGIC = Buffer.from('%PDF', 'latin1');
const ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]); // "PK\x03\x04"

/** Mirror of the existing inline-text cap so a huge document can't flood the model context. */
export const MAX_EXTRACTED_CHARS = 200_000;

/**
 * Detect a supported document format from the leading bytes + filename.
 * Returns null for anything we don't extract (the caller keeps its behaviour).
 *
 * DOCX shares the ZIP magic with .xlsx/.pptx/.jar, so we additionally gate on
 * the `.docx` extension — attempting a Word-body extraction on a spreadsheet
 * would just throw, and we'd rather let those fall through to the 415 path.
 */
export function detectDocumentFormat(buf: Buffer, fileName: string): ExtractableFormat | null {
	if (buf.length >= 4 && buf.subarray(0, 4).equals(PDF_MAGIC)) return 'pdf';
	if (
		buf.length >= 4 &&
		buf.subarray(0, 4).equals(ZIP_MAGIC) &&
		fileName.toLowerCase().endsWith('.docx')
	) {
		return 'docx';
	}
	return null;
}

/** Cap an extracted text at MAX_EXTRACTED_CHARS, with a note of what was dropped. */
export function capExtractedText(text: string): { text: string; truncated: boolean; omittedChars: number } {
	if (text.length <= MAX_EXTRACTED_CHARS) return { text, truncated: false, omittedChars: 0 };
	const omitted = text.length - MAX_EXTRACTED_CHARS;
	return {
		text: `${text.slice(0, MAX_EXTRACTED_CHARS)}\n[…truncated, ${String(omitted)} chars omitted]`,
		truncated: true,
		omittedChars: omitted,
	};
}

/**
 * Hard ceiling on a DOCX's *decompressed* size. The 10 MB base64 upload cap
 * bounds the COMPRESSED input, but DEFLATE inflates ~1000x, so a small malicious
 * .docx (a repetitive `word/document.xml`) can expand to gigabytes inside
 * `mammoth.extractRawText` and OOM the worker before MAX_EXTRACTED_CHARS (which
 * only caps the OUTPUT string) ever applies. We pre-scan the ZIP central
 * directory — reading the declared uncompressed sizes WITHOUT inflating anything
 * — and reject before handing the buffer to mammoth. 50 MB is far above any real
 * text document (even image-heavy ones) yet far below the GB range a bomb needs.
 */
export const MAX_DOCX_DECOMPRESSED_BYTES = 50 * 1024 * 1024;

/**
 * Reject a DOCX that decompresses to more than `max` bytes, with peak memory
 * bounded to `max` (NOT the bomb's full size). Walks the ZIP central directory
 * for each entry's compressed range, then ACTUALLY inflates it through a hard
 * output cap (`zlib` `maxOutputLength`) and sums the real output against the
 * budget. Checking the *declared* uncompressed size is not enough: jszip (and
 * pako) inflate the real DEFLATE stream and only notice a size mismatch AFTER
 * fully materializing it, so a bomb that lies about its declared size would
 * still OOM the worker before mammoth. Inflating with a cap measures the TRUE
 * size and aborts at the budget. A ZIP64 sentinel (0xFFFFFFFF) is rejected
 * outright (a real text .docx never needs it). If the structure can't be parsed
 * the buffer is left to mammoth, which rejects a non-ZIP with a DocumentExtractError.
 *
 * Exported for unit testing.
 */
export function assertDocxWithinDecompressedBound(buf: Buffer, max: number): void {
	const EOCD_SIG = 0x06054b50;
	const CDH_SIG = 0x02014b50;
	const LFH_SIG = 0x04034b50;
	// EOCD is the trailing 22 bytes (Office docs carry no archive comment); scan
	// back up to the 64 KB a comment could otherwise add.
	let eocd = -1;
	const minPos = Math.max(0, buf.length - 22 - 0xffff);
	for (let i = buf.length - 22; i >= minPos; i--) {
		if (buf.readUInt32LE(i) === EOCD_SIG) { eocd = i; break; }
	}
	if (eocd < 0) return; // not a parseable ZIP — let mammoth throw
	const entries = buf.readUInt16LE(eocd + 10);
	let off = buf.readUInt32LE(eocd + 16); // central-directory start offset
	let remaining = max;
	const tooLarge = (): never => {
		throw new DocumentExtractError('docx', 'document is too large to read safely');
	};
	for (let n = 0; n < entries; n++) {
		// A central-directory record we cannot read means we cannot reliably find
		// the NEXT record either — stop (jszip would fail to parse it too). But a
		// problem with a single entry's *data* (truncated / corrupt / unknown
		// method) must NOT abort the whole scan: the central record still tells us
		// where the next record is, and mammoth inflates entries LAZILY (only the
		// parts it reads, e.g. word/document.xml), so a junk entry crafted to make
		// us bail early could otherwise hide a real bomb in a later entry. Skip the
		// bad entry, keep scanning.
		if (off + 46 > buf.length || buf.readUInt32LE(off) !== CDH_SIG) return; // central dir unreadable — defer to mammoth
		const method = buf.readUInt16LE(off + 10);
		const compSize = buf.readUInt32LE(off + 20);
		const uncompDeclared = buf.readUInt32LE(off + 24);
		const nameLen = buf.readUInt16LE(off + 28);
		const extraLen = buf.readUInt16LE(off + 30);
		const commentLen = buf.readUInt16LE(off + 32);
		const localOff = buf.readUInt32LE(off + 42);
		const nextOff = off + 46 + nameLen + extraLen + commentLen; // reliable from the central record
		// ZIP64 escapes the 32-bit size fields — a real text document never needs
		// it, so treat the sentinel as a refusal rather than parsing the extra field.
		if (uncompDeclared === 0xffffffff || compSize === 0xffffffff || localOff === 0xffffffff) tooLarge();
		if (method === 0) {
			// stored: real uncompressed size == compressed size (the declared field is untrusted)
			remaining -= compSize;
			if (remaining < 0) tooLarge();
		} else if (method === 8 && compSize > 0 && localOff + 30 <= buf.length && buf.readUInt32LE(localOff) === LFH_SIG) {
			// Find the data start from the LOCAL header's own name/extra lengths
			// (they can differ from the central record), then inflate with a cap.
			const lNameLen = buf.readUInt16LE(localOff + 26);
			const lExtraLen = buf.readUInt16LE(localOff + 28);
			const dataStart = localOff + 30 + lNameLen + lExtraLen;
			if (dataStart + compSize <= buf.length) {
				const comp = buf.subarray(dataStart, dataStart + compSize);
				try {
					const out = zlib.inflateRawSync(comp, { maxOutputLength: remaining });
					remaining -= out.length;
				} catch (err) {
					// Over the cap -> reject. Any other inflate error (corrupt stream)
					// -> skip this one entry and keep scanning the rest.
					if ((err as NodeJS.ErrnoException | undefined)?.code === 'ERR_BUFFER_TOO_LARGE') tooLarge();
				}
			}
			// truncated data (dataStart+compSize past EOF) -> skip this entry, keep scanning
		}
		off = nextOff;
	}
}

/** Where the child process starts: the built `.js` beside this module, or under tsx its `.ts` source. */
export interface DocumentReaderEntry {
	path: string;
	execArgv: readonly string[];
}

function defaultEntry(): DocumentReaderEntry {
	const here = fileURLToPath(import.meta.url);
	if (here.endsWith('.ts')) return { path: join(dirname(here), 'document-extract-child.ts'), execArgv: ['--import', 'tsx'] };
	return { path: join(dirname(here), 'document-extract-child.js'), execArgv: [] };
}

/**
 * The limits of the document readers. Exported so tests can narrow them; the engine
 * never changes them.
 * - `timeoutMs`: the child is killed (SIGKILL) this long after it starts.
 * - `rssMaxBytes`: on Linux, the child's resident memory is read every `rssPollMs`
 *   from /proc and the child is killed above it. Elsewhere only the heap limit
 *   (`heapMb`, which does not bound buffers) and the time limit hold.
 * - `maxChildren` readers at once; a further document waits up to `slotWaitMs` for
 *   a place, behind at most `maxWaiters` others, and is refused past either.
 */
export const DOCUMENT_READER = {
	timeoutMs: 15_000,
	heapMb: 256,
	rssMaxBytes: 512 * 1024 * 1024,
	rssPollMs: 50,
	maxChildren: 2,
	slotWaitMs: 30_000,
	maxWaiters: 8,
	entry: null as DocumentReaderEntry | null,
	/** Whether this Node accepts a flag (a test can make it a Node that does not). */
	nodeAccepts: (flag: string): boolean => process.allowedNodeEnvironmentFlags.has(flag),
};

let readersRunning = 0;
const slotWaiters: Array<() => void> = [];

async function takeReaderSlot(): Promise<void> {
	if (readersRunning < DOCUMENT_READER.maxChildren) {
		readersRunning++;
		return;
	}
	if (slotWaiters.length >= DOCUMENT_READER.maxWaiters) throw new DocumentBusyError();
	await new Promise<void>((resolve, reject) => {
		const take = (): void => { clearTimeout(timer); resolve(); };
		// run-group-starter: cleared when the place comes free, and it ends within slotWaitMs either way.
		const timer = setTimeout(() => {
			const at = slotWaiters.indexOf(take);
			if (at >= 0) slotWaiters.splice(at, 1);
			reject(new DocumentBusyError());
		}, DOCUMENT_READER.slotWaitMs);
		slotWaiters.push(take);
	});
}

/** Hand the place to the next waiter, or free it. */
function giveReaderSlot(): void {
	const next = slotWaiters.shift();
	if (next) next();
	else readersRunning--;
}

/** The child's resident memory in bytes, or null when it cannot be read. */
function residentBytesOf(pid: number): number | null {
	try {
		const m = /^VmRSS:\s+(\d+)\s+kB/m.exec(readFileSync(`/proc/${String(pid)}/status`, 'utf8'));
		return m ? Number(m[1]) * 1024 : null;
	} catch {
		return null;
	}
}

/** The longest error message a child may hand back; it is shown in the upload's refusal. */
const CHILD_MESSAGE_MAX = 300;

/**
 * What the child may answer, and nothing else: the result of the format asked for,
 * a text no longer than the cap and its note, or a short message. Anything else is
 * read as an answer that could not be read.
 */
function resultOf(raw: unknown, format: ExtractableFormat): DocumentExtractResult | DocumentExtractError {
	const bad = new DocumentExtractError(format, 'the document reader gave no usable answer');
	if (typeof raw !== 'object' || raw === null) return bad;
	const msg = raw as { ok?: unknown; result?: unknown; message?: unknown };
	if (msg.ok === false) {
		if (typeof msg.message !== 'string') return bad;
		const message = msg.message.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').slice(0, CHILD_MESSAGE_MAX);
		return new DocumentExtractError(format, message);
	}
	if (msg.ok !== true || typeof msg.result !== 'object' || msg.result === null) return bad;
	const r = msg.result as { format?: unknown; text?: unknown; truncated?: unknown; omittedChars?: unknown };
	if (r.format !== format || typeof r.text !== 'string' || typeof r.truncated !== 'boolean') return bad;
	if (typeof r.omittedChars !== 'number' || !Number.isSafeInteger(r.omittedChars) || r.omittedChars < 0) return bad;
	if (r.truncated !== (r.omittedChars > 0)) return bad;
	if (r.text.length > MAX_EXTRACTED_CHARS + 64) return bad;
	return { format, text: r.text, truncated: r.truncated, omittedChars: r.omittedChars };
}

/** `--disable-sigusr1` where this Node accepts it, else nothing. */
function debuggerOff(): string[] {
	return DOCUMENT_READER.nodeAccepts(SIGNAL_DEBUGGER_OFF) ? [SIGNAL_DEBUGGER_OFF] : [];
}

/** Read one document in a child process within the limits of DOCUMENT_READER. */
function readInChild(format: ExtractableFormat, buf: Buffer): Promise<DocumentExtractResult> {
	const entry = DOCUMENT_READER.entry ?? defaultEntry();
	return new Promise((resolve, reject) => {
		let child: ReturnType<typeof fork>;
		try {
			child = fork(entry.path, [], {
				// None of the engine's environment, so a parser cannot echo it by accident (see the
				// module comment: this is no boundary against a parser that runs code).
				env: { PATH: process.env['PATH'] ?? '' },
				// The signal debugger off first, as for every node in the image (signal-debugger.ts):
				// the environment that carried it in NODE_OPTIONS is not passed on. Only where this
				// Node knows the flag (from 22.14): an older one would refuse to start the reader.
				execArgv: [...debuggerOff(), `--max-old-space-size=${String(DOCUMENT_READER.heapMb)}`, ...entry.execArgv],
				serialization: 'advanced',
				stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
			});
		} catch {
			reject(new DocumentExtractError(format, 'the document reader could not start'));
			return;
		}
		let settled = false;
		const limit = (): DocumentExtractError =>
			new DocumentExtractError(format, 'reading it took too long or needed too much memory', 'limit');
		const finish = (settle: () => void): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (poll !== undefined) clearInterval(poll);
			if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
			settle();
		};
		// run-group-starter: the timer, the poll and the child's listeners below all end in finish(), with this read.
		const timer = setTimeout(() => { finish(() => { reject(limit()); }); }, DOCUMENT_READER.timeoutMs);
		const poll = process.platform === 'linux'
			? setInterval(() => {
				const rss = child.pid === undefined ? null : residentBytesOf(child.pid);
				if (rss !== null && rss > DOCUMENT_READER.rssMaxBytes) finish(() => { reject(limit()); });
			}, DOCUMENT_READER.rssPollMs)
			: undefined;
		// run-group-starter: a once-listener on this read's own child, which is killed in finish().
		child.once('message', (raw: unknown) => {
			const result = resultOf(raw, format);
			finish(() => { if (result instanceof DocumentExtractError) reject(result); else resolve(result); });
		});
		// 'close', not 'exit': it comes after the IPC channel has delivered every message, where 'exit'
		// can come while the end of a long answer is still in it.
		// run-group-starter: a once-listener on this read's own child.
		child.once('close', (_code, signal) => {
			// A heap past its limit aborts the child (V8 calls abort(): SIGABRT); other early ends are unreadable files.
			const overHeap = signal === 'SIGABRT';
			finish(() => { reject(overHeap ? limit() : new DocumentExtractError(format, 'the document reader ended without an answer')); });
		});
		// run-group-starter: a once-listener on this read's own child.
		child.once('error', () => {
			finish(() => { reject(new DocumentExtractError(format, 'the document reader could not start')); });
		});
		child.send({ format, data: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) }, (err) => {
			if (err) finish(() => { reject(new DocumentExtractError(format, 'the document reader could not start')); });
		});
	});
}

/**
 * Extract plain text from a supported document. Returns null when the format is
 * not one we extract (caller keeps existing handling); throws
 * `DocumentExtractError` when a recognized format cannot be read (corrupt,
 * encrypted, scanned image-only, or past the time or memory limit) and
 * `DocumentBusyError` when no reader came free in time.
 */
export async function extractDocumentText(
	buf: Buffer,
	fileName: string,
): Promise<DocumentExtractResult | null> {
	const format = detectDocumentFormat(buf, fileName);
	if (format === null) return null;
	await takeReaderSlot();
	try {
		return await readInChild(format, buf);
	} finally {
		giveReaderSlot();
	}
}
