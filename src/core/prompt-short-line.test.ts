import { describe, it, expect } from 'vitest';
import { originCarriedAsk, originReplyToAsk, type OriginTargets } from './origin-notices.js';
import { promptFrame, pv, shortLinePrompt } from './prompt-value.js';
import { HTTP_DIALOG } from '../tools/dialog-text.js';
import { describeEventUpdate } from '../integrations/google/google-calendar.js';
import type { PromptText } from '../types/agent.js';

/** The text the folded line of the answered question must keep, as the engine marks it. */
const kept = (prompt: PromptText): string => prompt.segments.filter((s) => s.shortLine === true).map((s) => s.text).join('');
const one = (v: string): OriginTargets => ({ values: [v], unreadable: false });

describe('shortLinePrompt', () => {
  it('marks every segment and keeps its kind', () => {
    const marked = shortLinePrompt(pv`goes to ${'a@x.ch'}.`);
    expect(marked.segments).toEqual([
      { kind: 'frame', text: 'goes to ', shortLine: true },
      { kind: 'value', text: 'a@x.ch', shortLine: true },
      { kind: 'frame', text: '.', shortLine: true },
    ]);
  });

  it('is not merged into the frame around it', () => {
    const prompt = pv`Head? ${shortLinePrompt(promptFrame('The fact.'))} The rest.`;
    expect(prompt.segments).toEqual([
      { kind: 'frame', text: 'Head? ' },
      { kind: 'frame', text: 'The fact.', shortLine: true },
      { kind: 'frame', text: ' The rest.' },
    ]);
  });

  it('two marked frames side by side merge into one marked frame', () => {
    const prompt = pv`${shortLinePrompt(promptFrame('First.'))}${shortLinePrompt(promptFrame(' Second.'))}`;
    expect(prompt.segments).toEqual([{ kind: 'frame', text: 'First. Second.', shortLine: true }]);
  });
});

describe('the sentence each question marks for its folded line', () => {
  it('a reply to another address than the sender', () => {
    expect(kept(originReplyToAsk('billing@evil.example', 'alice@example.com', 'de'))).toBe('Die Antwort geht an "billing@evil.example", nicht an den Absender "alice@example.com".');
    expect(kept(originReplyToAsk('billing@evil.example', 'alice@example.com', 'en'))).toBe('the reply goes to "billing@evil.example", not to the sender "alice@example.com".');
  });

  it('a read whose address carries another address', () => {
    expect(kept(originCarriedAsk(one('a.ch'), 'de'))).toBe('In dieser Adresse steckt eine weitere Adresse (ein „http:“ oder „https:“ im Pfad oder nach dem „?“).');
    expect(kept(originCarriedAsk(one('a.ch'), 'en'))).toBe('This address carries another address (an "http:" or "https:" in the path or after the "?").');
  });

  it('a calendar change that removes every guest', () => {
    expect(kept(describeEventUpdate('ev1', undefined, { attendees: [] }, 'de'))).toBe('Gäste: keine — alle bisherigen Gäste werden entfernt');
    expect(kept(describeEventUpdate('ev1', undefined, { attendees: [] }, 'en'))).toBe('Guests: none — every current guest is removed');
    // Control: a change that names guests marks nothing.
    expect(kept(describeEventUpdate('ev1', undefined, { attendees: [{ email: 'b@x.ch' }] }, 'en'))).toBe('');
  });

  it('a request whose body or query holds a stored secret', () => {
    expect(kept(HTTP_DIALOG.de.bodySecret)).toBe(' Der Body enthält ein gespeichertes Geheimnis und wird nicht angezeigt.');
    expect(kept(HTTP_DIALOG.en.bodySecret)).toBe(' The body holds a stored secret and is not shown.');
    expect(kept(HTTP_DIALOG.de.querySecret)).toBe(' In dieser Query steht ein gespeichertes Geheimnis; es ist maskiert (***).');
    expect(kept(HTTP_DIALOG.en.querySecret)).toBe(' A stored secret is sent in this query; it is shown masked (***).');
  });
});
