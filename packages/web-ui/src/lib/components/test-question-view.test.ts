import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * A member's test question, where the owner sees it (U-529): the chat shows one line naming whom it
 * waits for instead of an answer card, and the nav marks its thread without the amber "needs you".
 *
 * Source-level because a Svelte component cannot be imported in vitest (the root config has no
 * svelte plugin); the store half is tested with real state in `chat-test-question.svelte.test.ts`.
 *
 * ⚠ What this does NOT check: how the line looks, or that German and English say the same thing.
 */
const HERE = fileURLToPath(new URL('.', import.meta.url));
const CHAT = readFileSync(`${HERE}ChatView.svelte`, 'utf8');
const SHELL = readFileSync(`${HERE}AppShell.svelte`, 'utf8');
const I18N = readFileSync(`${HERE}../i18n.svelte.ts`, 'utf8');

const entry = (key: string): string => {
	const m = new RegExp(`'${key.replace('.', '\\.')}':\\s*\\{([\\s\\S]*?)\\},`).exec(I18N);
	expect(m, `${key} exists`).not.toBeNull();
	return m![1]!;
};

describe('a member\'s test question, as the owner sees it', () => {
	it('the chat shows the line with whom it waits for, and no field of the question or answer control', () => {
		const start = CHAT.indexOf('{#if pendingTestQuestion}');
		expect(start, 'the block is there').toBeGreaterThan(-1);
		const block = CHAT.slice(start, CHAT.indexOf('{/if}', start));
		expect(block).toContain("tf('chat.test_question_owner', { who: pendingTestQuestion.who })");
		// Nothing of a question is rendered there: no question text, no options, no answer control.
		expect(block).not.toMatch(/\.question\b|\.options\b|\.segments\b|<button|<input|<textarea/);
		for (const lang of ['de', 'en']) expect(entry('chat.test_question_owner')).toMatch(new RegExp(`\\b${lang}:\\s*'[^']*\\{who\\}[^']*'`));
	});

	it('the nav names whom the thread waits for and drops the amber ping; an ordinary question keeps both', () => {
		expect(SHELL).toContain("{@const testOf = runStatus === 'awaiting_input' ? getTestQuestionOf(thread.id) : undefined}");
		expect(SHELL).toMatch(/aria-label=\{testOf !== undefined \? tf\('threads\.run_awaiting_test', \{ who: testOf \}\) : runStatusLabel\(runStatus\)\}/);
		expect(SHELL).toMatch(/title=\{testOf !== undefined \? tf\('threads\.run_awaiting_test', \{ who: testOf \}\) : runStatusLabel\(runStatus\)\}/);
		// The test branch comes before the amber one and carries no ping.
		const testBranch = SHELL.slice(SHELL.indexOf('{#if testOf !== undefined}'), SHELL.indexOf("{:else if runStatus === 'awaiting_input'}"));
		expect(testBranch.length, 'the test branch precedes the amber one').toBeGreaterThan(0);
		expect(testBranch).not.toMatch(/animate-ping|bg-warning/);
		// Positive control: the amber ping is still there for an ordinary question.
		const amber = SHELL.slice(SHELL.indexOf("{:else if runStatus === 'awaiting_input'}"), SHELL.indexOf("{:else if runStatus === 'interrupted'}"));
		expect(amber).toMatch(/bg-warning\/70[^"]*animate-ping/);
		for (const lang of ['de', 'en']) expect(entry('threads.run_awaiting_test')).toMatch(new RegExp(`\\b${lang}:\\s*'[^']*\\{who\\}[^']*'`));
	});
});
