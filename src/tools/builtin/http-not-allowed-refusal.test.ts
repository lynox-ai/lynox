import { describe, expect, it } from 'vitest';
import { CONSENT_UNRECOGNISED_SENTENCE } from '../../core/consent-ask.js';
import { notAllowedRefusal } from './http.js';

// What the model is told when a request that needed a yes did not get one. Only a recognised no
// says the user declined; nothing claims anything about the token.
describe('notAllowedRefusal', () => {
  const lead = 'Blocked: outbound POST to api.example';
  const held = ' Why it is held: it sets the order status.';

  it('says the user declined only for a recognised no', () => {
    expect(notAllowedRefusal('deny', lead, held)).toBe(
      'Blocked: outbound POST to api.example. The user declined this request when asked, so it was not sent.'
      + ' Why it is held: it sets the order status.'
      + ' The decline says nothing about the token or the connection. Do not name another cause. Tell the user it was not sent. Send it again only if the user asks for it.',
    );
  });

  it('claims no decline when no yes came', () => {
    expect(notAllowedRefusal('dismissed', lead)).toBe(
      'Blocked: outbound POST to api.example. The request needed a yes and did not get one, so it was not sent.'
      + ' This says nothing about the token or the connection. Do not name another cause. Tell the user it was not sent. Send it again only if the user asks for it.',
    );
  });

  it('keeps why the write is held when no yes came', () => {
    expect(notAllowedRefusal('dismissed', lead, held)).toBe(
      'Blocked: outbound POST to api.example. The request needed a yes and did not get one, so it was not sent.'
      + ' Why it is held: it sets the order status.'
      + ' This says nothing about the token or the connection. Do not name another cause. Tell the user it was not sent. Send it again only if the user asks for it.',
    );
  });

  it('after an answer that was none of the choices, says only that it was not sent, then why', () => {
    expect(notAllowedRefusal('unrecognised', lead, held)).toBe(
      `Blocked: outbound POST to api.example. The request was not sent. Why it is held: it sets the order status. ${CONSENT_UNRECOGNISED_SENTENCE}`,
    );
  });

  it('never says declined or denied without a recognised no', () => {
    for (const outcome of ['dismissed', 'unrecognised', 'text'] as const) {
      expect(notAllowedRefusal(outcome, lead, held), outcome).not.toMatch(/declined|denied/);
    }
  });

  it('adds no second full stop after a lead that already ends one', () => {
    expect(notAllowedRefusal('deny', 'Blocked: data in the query.')).toMatch(/^Blocked: data in the query\. The user declined/);
    expect(notAllowedRefusal('deny', 'Blocked: data in the query')).toMatch(/^Blocked: data in the query\. The user declined/);
  });

  it('claims nothing about a token having been checked', () => {
    for (const outcome of ['deny', 'dismissed', 'unrecognised'] as const) {
      expect(notAllowedRefusal(outcome, lead), outcome).not.toMatch(/no token|token was|was checked|invalid|expired/i);
    }
  });
});
