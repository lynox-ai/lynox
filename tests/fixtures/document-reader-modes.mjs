// A stand-in for the document reader's child process (src/core/document-extract-child.ts), for
// tests of the limits around it. The document's bytes after `%PDF-` name what it does.
const hold = [];

process.once('message', (msg) => {
	const mode = Buffer.from(msg.data).toString('latin1').slice('%PDF-'.length);
	const send = (m) => process.send(m, () => process.exit(0));
	switch (mode) {
		case 'argv':
			send({ ok: false, message: JSON.stringify(process.execArgv) });
			return;
		case 'heap': {
			// The JS heap, which the heap limit bounds: past it V8 aborts the process.
			const grow = () => { for (let i = 0; i < 100_000; i++) hold.push({ i, s: `x${i}` }); setImmediate(grow); };
			grow();
			return;
		}
		case 'long-valid':
			send({ ok: true, result: { format: 'pdf', text: 'y'.repeat(199_000), truncated: false, omittedChars: 0 } });
			return;
		case 'hang':
			setInterval(() => {}, 1000);
			return;
		case 'hog':
			// Buffers, which a heap limit does not bound.
			setInterval(() => { hold.push(Buffer.alloc(32 * 1024 * 1024, 1)); }, 5);
			return;
		case 'env':
			send({ ok: false, message: JSON.stringify(Object.keys(process.env).sort()) });
			return;
		case 'pid':
			send({ ok: false, message: String(process.pid) });
			return;
		case 'other-format':
			send({ ok: true, result: { format: 'docx', text: 'x', truncated: false, omittedChars: 0 } });
			return;
		case 'long-text':
			send({ ok: true, result: { format: 'pdf', text: 'x'.repeat(300_000), truncated: false, omittedChars: 0 } });
			return;
		case 'control-message':
			send({ ok: false, message: `a\nb\u2028c${'d'.repeat(1000)}` });
			return;
		case 'exit':
			process.exit(3);
			return;
		default:
			if (mode.startsWith('hang-pid:')) {
				// Writes its pid where the test can read it, then never answers.
				import('node:fs').then(({ writeFileSync }) => { writeFileSync(mode.slice('hang-pid:'.length), String(process.pid)); });
				setInterval(() => {}, 1000);
				return;
			}

			send({ ok: true, result: { format: 'pdf', text: mode, truncated: false, omittedChars: 0 } });
	}
});
