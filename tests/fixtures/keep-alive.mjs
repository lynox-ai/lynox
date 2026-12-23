// Preloaded into the document reader's process by a test: keeps its loop alive, as a parse that
// still has work queued does, so only its own handler can end it when the engine goes.
setInterval(() => {}, 1000);
