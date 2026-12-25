import { describe, it, expect, afterEach } from 'vitest';
import { getLocale, setLocale, t } from '../i18n.svelte.js';
import { CODES, closedCodeOf, closedDraftAllowed, closedSentenceKey, type ClosedCode, type ClosedReader } from './closed-question.js';

// A question closed because the run that asked it was lost (its process went away while it
// waited): the engine answers a late answer with one of two codes, by whether a schedule runs the
// plan again. Each code is read, says its own sentence for the owner and for a helper, and never
// puts the answer back into the message field: the way on is in the plan's triggers, not the chat.

const LOST: readonly ClosedCode[] = ['run_lost_scheduled', 'run_lost_one_shot'];
const READERS: readonly ClosedReader[] = ['owner', 'mandate'];
const START = {
	de: 'Diese Frage wurde geschlossen, weil lynox neu gestartet ist. Deine Antwort wurde nicht verwendet.',
	en: 'This question was closed because lynox restarted. Your answer was not used.',
};
const SENTENCES: Record<string, { de: string; en: string }> = {
	'run_lost_scheduled.owner': {
		de: `${START.de} Der Plan läuft am nächsten Termin wieder und fragt dann bei Bedarf neu. Soll er früher laufen, prüf zuerst, was schon erledigt ist, und tippe dann unter Automation → Trigger auf „Jetzt ausführen“.`,
		en: `${START.en} The plan runs again at its next scheduled time and asks again if it needs to. To run it sooner, first check what it already did, then tap “Run now” under Automation → Triggers.`,
	},
	'run_lost_one_shot.owner': {
		de: `${START.de} Der Plan läuft nicht von selbst noch einmal. Soll er laufen, prüf zuerst, was schon erledigt ist, und tippe dann unter Automation → Trigger auf „Jetzt ausführen“.`,
		en: `${START.en} The plan does not run again on its own. If it should, first check what it already did, then tap “Run now” under Automation → Triggers.`,
	},
	'run_lost_scheduled.mandate': { de: `${START.de} Wende dich an den Inhaber.`, en: `${START.en} Ask the owner.` },
	'run_lost_one_shot.mandate': { de: `${START.de} Wende dich an den Inhaber.`, en: `${START.en} Ask the owner.` },
};

const before = getLocale();
afterEach(() => setLocale(before));

describe('a question closed because the run that asked was lost', () => {
	it('both codes are in the record of codes and are read from a 410 body', () => {
		for (const code of LOST) {
			expect(CODES[code], code).toBe(true);
			expect(closedCodeOf(code), code).toBe(code);
		}
	});

	it('each code and reader names its own key, not the bare expiry and not the restart sentence', () => {
		const keys = new Set<string>();
		for (const code of LOST) {
			for (const reader of READERS) {
				const key = closedSentenceKey(code, reader);
				expect(key).toBe(`chat.prompt_closed.${code}.${reader}`);
				expect(key).not.toBe('chat.prompt_expired');
				expect(key).not.toBe('chat.prompt_closed_restart');
				keys.add(key);
			}
		}
		expect(keys.size, 'four distinct keys').toBe(4);
	});

	it('each key says its sentence word for word, in German and in English', () => {
		for (const code of LOST) {
			for (const reader of READERS) {
				const key = closedSentenceKey(code, reader);
				const want = SENTENCES[`${code}.${reader}`]!;
				setLocale('de');
				expect(t(key), `${key} de`).toBe(want.de);
				setLocale('en');
				expect(t(key), `${key} en`).toBe(want.en);
			}
		}
	});

	it('never puts the answer back into the message field, for the owner or a helper', () => {
		for (const code of LOST) {
			for (const reader of READERS) expect(closedDraftAllowed(code, reader), `${code} ${reader}`).toBe(false);
		}
	});
});
