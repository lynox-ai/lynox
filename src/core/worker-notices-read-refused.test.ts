import { describe, expect, it } from 'vitest';
import { WORKER_NOTICES } from './worker-notices.js';
import { PUSH_BODY_MAX } from './escalation.js';

// The notice of a workflow that was refused a page, word for word in every combination, and its push.
// Written out here, not built from the notices: a change to a sentence has to show in this file.
const TEXT = {
  en: {
    asks: 'A step did not read a page. lynox needed your yes for that, and this run could not ask you. lynox asks like this when a workflow, or the chat it was made in, has read content from outside, even if the address is in the workflow.\n\nWhich website the page is on is shown under Automation › Triggers.',
    notAsked: 'A step did not read a page. lynox left it out because the workflow, or the chat it was made in, has read content from outside. This also applies if the address is in the workflow. For this workflow lynox does not ask, not even in the chat.\n\nWhich website the page is on is shown under Automation › Triggers.',
    scheduledAsks: ' There you can also pause the schedule. Until the workflow leaves the page out or lynox may read it, you get this message after every such run.',
    scheduledNotAsked: ' There you can also pause the schedule. Until the workflow leaves the page out, you get this message after every such run.',
    release: {
      one: '\n\nThe step reads through a saved API connection you set up. You can release it under Settings → API connections with “Allow reading without asking”. Later runs then read through it without asking.',
      many: '\n\nThe workflow reads through saved API connections you set up. You can release them under Settings → API connections with “Allow reading without asking”. Later runs then read through them without asking.',
    },
    inChat: ' If you start the workflow in the chat, lynox can ask you. A yes there does not count for the scheduled runs.',
    failure: '\n\nThe run also reported a failure, which can be about this page or about something else.',
    push: {
      asksOnly: 'A step did not read a page: lynox needed your yes, and this run could not ask you. What you can do is in the notice in lynox.',
      asksFailed: 'A step did not read a page: lynox needed your yes, and this run could not ask you. There was also an error. What you can do is in the notice in lynox.',
      notAskedOnly: 'A step did not read a page. lynox left it out. What you can do is in the notice in lynox.',
      notAskedFailed: 'A step did not read a page. lynox left it out. There was also an error. What you can do is in the notice in lynox.',
    },
  },
  de: {
    asks: 'Ein Schritt hat eine Seite nicht gelesen. Dafür brauchte lynox dein Ja, und dieser Lauf konnte dich nicht fragen. lynox fragt so, wenn ein Workflow oder der Chat, in dem er entstand, Inhalt von aussen gelesen hat, auch wenn die Adresse im Workflow steht.\n\nVon welcher Website die Seite ist, steht unter Automation → Trigger.',
    notAsked: 'Ein Schritt hat eine Seite nicht gelesen. lynox hat sie ausgelassen, weil der Workflow oder der Chat, in dem er entstand, Inhalt von aussen gelesen hat. Das gilt auch, wenn die Adresse im Workflow steht. Bei diesem Workflow fragt lynox nicht nach, auch nicht im Chat.\n\nVon welcher Website die Seite ist, steht unter Automation → Trigger.',
    scheduledAsks: ' Dort kannst du den Zeitplan auch pausieren. Bis der Workflow die Seite auslässt oder lynox sie lesen darf, kommt diese Meldung nach jedem solchen Lauf.',
    scheduledNotAsked: ' Dort kannst du den Zeitplan auch pausieren. Bis der Workflow die Seite auslässt, kommt diese Meldung nach jedem solchen Lauf.',
    release: {
      one: '\n\nDer Schritt liest über eine gespeicherte API-Verbindung, die du eingerichtet hast. Du kannst sie unter Einstellungen → API-Verbindungen mit „Lesen ohne Rückfrage erlauben“ freigeben. Dann lesen spätere Läufe über sie ohne Rückfrage.',
      many: '\n\nDer Workflow liest dabei über gespeicherte API-Verbindungen, die du eingerichtet hast. Du kannst sie unter Einstellungen → API-Verbindungen mit „Lesen ohne Rückfrage erlauben“ freigeben. Dann lesen spätere Läufe über sie ohne Rückfrage.',
    },
    inChat: ' Startest du den Workflow im Chat, kann lynox dich fragen. Ein Ja dort gilt nicht für die geplanten Läufe.',
    failure: '\n\nDer Lauf hat ausserdem einen Fehler gemeldet. Der Fehler kann an dieser Seite liegen oder an etwas anderem.',
    push: {
      asksOnly: 'Ein Schritt hat eine Seite nicht gelesen: Dafür brauchte lynox dein Ja, und dieser Lauf konnte dich nicht fragen. Was du tun kannst, steht in der Meldung in lynox.',
      asksFailed: 'Ein Schritt hat eine Seite nicht gelesen: Dafür brauchte lynox dein Ja, und dieser Lauf konnte dich nicht fragen. Dazu kam ein Fehler. Was du tun kannst, steht in der Meldung in lynox.',
      notAskedOnly: 'Ein Schritt hat eine Seite nicht gelesen. lynox hat sie ausgelassen. Was du tun kannst, steht in der Meldung in lynox.',
      notAskedFailed: 'Ein Schritt hat eine Seite nicht gelesen. lynox hat sie ausgelassen. Dazu kam ein Fehler. Was du tun kannst, steht in der Meldung in lynox.',
    },
  },
} as const;

const BOOLS = [true, false] as const;

// The release of a saved connection is named only in the owner's own run (chatAsks and release): a
// release would let another person's runs read without asking too. `release` is set only where every
// refused page is such a connection, in the singular for one host and the plural for more. Left out, it
// is not named.
describe('the notice of a workflow refused a page names the way out through a saved connection', () => {
  for (const lang of ['en', 'de'] as const) {
    const w = TEXT[lang];
    for (const chatAsks of BOOLS) for (const scheduled of BOOLS) for (const only of BOOLS) for (const release of ['one', 'many', undefined] as const) {
      it(`${lang}: chatAsks ${String(chatAsks)}, scheduled ${String(scheduled)}, only ${String(only)}, release ${String(release)}`, () => {
        const named = chatAsks && release !== undefined;
        const expected = (chatAsks ? w.asks : w.notAsked) + (scheduled ? (named ? w.scheduledAsks : w.scheduledNotAsked) : '') + (named ? w.release[release] : '')
          + (chatAsks ? w.inChat : '') + (only ? '' : w.failure);
        const at = release === undefined ? { only, scheduled, chatAsks } : { only, scheduled, chatAsks, release };
        expect(WORKER_NOTICES[lang].workflowReadRefused(at)).toBe(expected);
      });
    }
  }
});

describe('its push is short and says where the way out is', () => {
  for (const lang of ['en', 'de'] as const) {
    const p = TEXT[lang].push;
    it(`${lang}: the four forms, word for word`, () => {
      const n = WORKER_NOTICES[lang];
      expect(n.workflowReadRefusedPush({ only: true, chatAsks: true })).toBe(p.asksOnly);
      expect(n.workflowReadRefusedPush({ only: false, chatAsks: true })).toBe(p.asksFailed);
      expect(n.workflowReadRefusedPush({ only: true, chatAsks: false })).toBe(p.notAskedOnly);
      expect(n.workflowReadRefusedPush({ only: false, chatAsks: false })).toBe(p.notAskedFailed);
    });
    it(`${lang}: the longest is not cut (a push keeps ${String(PUSH_BODY_MAX)} characters)`, () => {
      expect(PUSH_BODY_MAX).toBe(200);
      expect(WORKER_NOTICES[lang].workflowReadRefusedPush({ only: false, chatAsks: true }).length).toBeLessThanOrEqual(PUSH_BODY_MAX);
    });
  }
});
