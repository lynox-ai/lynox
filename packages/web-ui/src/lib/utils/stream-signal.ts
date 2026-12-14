import type { ChatMessage } from '../stores/chat.svelte.js';

type SignalMessage = Pick<ChatMessage, 'content' | 'blocks' | 'toolCalls' | 'knowledgeWrites' | 'followUps'>;

/**
 * A number that changes whenever the chat list grows: the stick-to-bottom effect in ChatView
 * re-runs on it, so a reader who follows the end stays at the end.
 *
 * Two things arrive AFTER the answer text settled and are appended to the last assistant
 * message: knowledge chips (near the end of a turn) and the follow-up chips (after `done`, from
 * a separate call). Each must count here. Without it the effect never re-runs for that late
 * height change and the chips render below the fold, under the composer — for a knowledge chip
 * the person then judges an untrusted capture without ever seeing its wording; for follow-up
 * chips on a phone they simply never appear.
 */
export function streamSignalOf(messages: readonly SignalMessage[]): number {
	let s = messages.length;
	for (const m of messages) {
		s += m.content.length;
		if (m.blocks) s += m.blocks.length;
		if (m.toolCalls) s += m.toolCalls.length;
		if (m.knowledgeWrites) s += m.knowledgeWrites.length;
		if (m.followUps) s += m.followUps.length;
	}
	return s;
}
