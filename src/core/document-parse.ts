/**
 * The parse of an uploaded PDF or Word file. Imported only by the child process
 * (`document-extract-child.ts`): the engine never loads `unpdf` or `mammoth`, so a
 * document that takes too long or too much memory to read ends with that process,
 * not with the engine. `extractDocumentText` (document-extract.ts) starts it.
 */
import { extractText, getDocumentProxy } from 'unpdf';
import mammoth from 'mammoth';
import {
	DocumentExtractError,
	MAX_DOCX_DECOMPRESSED_BYTES,
	assertDocxWithinDecompressedBound,
	capExtractedText,
	type DocumentExtractResult,
	type ExtractableFormat,
} from './document-extract.js';

/** Read the text of a document whose format is already known. Throws `DocumentExtractError`. */
export async function parseDocument(format: ExtractableFormat, buf: Buffer): Promise<DocumentExtractResult> {
	if (format === 'pdf') {
		let merged: string;
		try {
			const doc = await getDocumentProxy(new Uint8Array(buf));
			const { text } = await extractText(doc, { mergePages: true });
			merged = Array.isArray(text) ? text.join('\n') : String(text);
		} catch (err) {
			throw new DocumentExtractError('pdf', err instanceof Error ? err.message : 'PDF parse failed');
		}
		const trimmed = merged.trim();
		if (trimmed.length === 0) {
			throw new DocumentExtractError('pdf', 'No extractable text (the PDF may be scanned/image-only)');
		}
		return { format, ...capExtractedText(trimmed) };
	}

	// docx — bound the decompressed size BEFORE mammoth inflates the zip (throws
	// DocumentExtractError on a decompression bomb; its own inflation is hard-capped).
	assertDocxWithinDecompressedBound(buf, MAX_DOCX_DECOMPRESSED_BYTES);
	let value: string;
	try {
		value = (await mammoth.extractRawText({ buffer: buf })).value;
	} catch (err) {
		throw new DocumentExtractError('docx', err instanceof Error ? err.message : 'DOCX parse failed');
	}
	const trimmed = value.trim();
	if (trimmed.length === 0) {
		throw new DocumentExtractError('docx', 'No extractable text in the Word document');
	}
	return { format, ...capExtractedText(trimmed) };
}
