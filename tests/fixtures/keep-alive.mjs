// Preloaded into the document reader's process by a test: keeps its loop alive, as a parse that
// still has work queued does, so only its own handler can end it when the engine goes. Once the
// reader has added a 'disconnect' handler of its own, it tells the test, which then disconnects.
setInterval(() => {}, 1000);
const before = process.listenerCount('disconnect');
const poll = setInterval(() => {
	if (process.listenerCount('disconnect') > before) {
		clearInterval(poll);
		process.send?.('ready');
	}
}, 10);
