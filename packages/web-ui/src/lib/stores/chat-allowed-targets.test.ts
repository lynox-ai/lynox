import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * Where the chat store keeps the link targets of the open chat. Source-level, like
 * `thread-contained-store.test.ts`: the root vitest has no svelte plugin.
 */
const src = readFileSync(fileURLToPath(new URL('./chat.svelte.ts', import.meta.url)), 'utf8');

describe('the open chat\'s link targets in the chat store', () => {
	it('every stream hands its own thread to the event handler', () => {
		const calls = src.match(/handleSSEEvent\(eventType[^)]*\)/g) ?? [];
		expect(calls).toHaveLength(2);
		expect(calls.every((c) => /threadId(: sid)?\s*\}\)$/.test(c))).toBe(true);
	});

	it('a target joins the set only when its stream belongs to the open chat', () => {
		const at = src.indexOf("case 'allowed_target': {");
		expect(at).toBeGreaterThan(0);
		const body = src.slice(at, src.indexOf('break;\n\t\t}', at));
		const guard = body.indexOf('if (opts?.threadId === undefined || opts.threadId !== sessionId) break;');
		expect(guard).toBeGreaterThan(0);
		expect(guard).toBeLessThan(body.indexOf('setAllowedTargets('));
	});

	it('the set is replaced, not added to, when a chat is opened or a new one started', () => {
		expect(src.split("\tallowedTargets = new Set();\n\tlinkPolicy = { links: 'checked', allowed: allowedTargets };\n").length - 1).toBe(2);
		expect(src).toContain('if (gen === _resumeGeneration) setAllowedTargets(targetSet(msgData.allowedTargets));');
	});
});
