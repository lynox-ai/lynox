import { describe, it, expect } from 'vitest';
import { streamSignalOf } from './stream-signal.js';
import type { ChatMessage } from '../stores/chat.svelte.js';

// The stick-to-bottom effect in ChatView re-runs only when this signal changes. Each case below
// is something appended to the last assistant message AFTER its text settled: if the signal
// stays the same, the view does not follow and the new content lands below the fold.
const settled = (): ChatMessage[] => [
	{ role: 'user', content: 'Drei Ideen für unseren Newsletter?' },
	{ role: 'assistant', content: 'Drei Ideen: Hinter den Kulissen, ein Profi-Tipp, ein saisonales Angebot.' },
];

describe('streamSignalOf', () => {
	it('changes when follow-up chips arrive after `done` on the settled answer', () => {
		const messages = settled();
		const before = streamSignalOf(messages);
		messages[1]!.followUps = [
			{ label: 'Idee 1 ausformulieren', task: 'Schreibe den Newsletter-Text für die erste Idee.' },
			{ label: 'Weitere Ideen', task: 'Gib mir drei weitere Ideen.' },
		];
		expect(streamSignalOf(messages)).not.toBe(before);
	});

	it('changes when a knowledge chip arrives on the settled answer', () => {
		const messages = settled();
		const before = streamSignalOf(messages);
		messages[1]!.knowledgeWrites = [{ id: 'kw-1', kind: 'fact', status: 'active', text: 'Die Bäckerei öffnet um 6 Uhr.' }];
		expect(streamSignalOf(messages)).not.toBe(before);
	});

	it('stays the same when nothing was added', () => {
		expect(streamSignalOf(settled())).toBe(streamSignalOf(settled()));
	});
});
