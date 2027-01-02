import { afterEach, describe, expect, it } from 'vitest';
import { capWay, resetPersistentBudget, setPersistentCaps } from './session-budget.js';
import { EVENT_RUN_LIMIT_NOT_STARTED, eventReasonSaid, limitStopCard, notRunReason, shownEventReason, WORKER_NOTICES } from './worker-notices.js';
import { parseLimitStopRunCause, parseStoredNotRunCause, storedNotRunCause, type LimitStopRunCause } from './not-run-cause.js';
import { limitStopForCaller } from '../tools/builtin/pipeline.js';
import { engineRunResults } from '../tools/builtin/task.js';
import { storedRunCause } from './task-manager.js';

const NOW = new Date('2026-06-15T12:00:00Z');
const SELF = { managed: false, selfHosted: true, now: NOW };

afterEach(() => { resetPersistentBudget(); });

describe('where the owner changes the limit per run, by where it comes from', () => {
  it('is the settings where the own value holds, on a hosted instance too', () => {
    setPersistentCaps({ setByEnv: ['session'], ownCaps: ['session'] });
    expect(capWay('session', true)).toBe('settings');
    expect(capWay('session', false)).toBe('settings');
  });

  it('is support under the plan\'s ceiling on a hosted instance', () => {
    setPersistentCaps({ setByEnv: ['session'] });
    expect(capWay('session', true)).toBe('support');
  });

  it('is nowhere to say under an environment ceiling on a self-hosted instance', () => {
    setPersistentCaps({ setByEnv: ['session'] });
    expect(capWay('session', false)).toBe('none');
  });

  it('is support on a hosted instance, and the settings on a self-hosted one without a ceiling', () => {
    setPersistentCaps({ setByEnv: ['daily', 'monthly'] });
    expect(capWay('session', true)).toBe('support');
    expect(capWay('session', false)).toBe('settings');
  });

  it('reads the limit per run\'s own origin, not the daily budget\'s', () => {
    setPersistentCaps({ setByEnv: ['session', 'daily'], ownCaps: ['daily'] });
    expect(capWay('daily', true)).toBe('settings');
    expect(capWay('session', true)).toBe('support');
  });
});

describe('a run the limit per run did not let start, as its notice says it', () => {
  const cause = (way?: 'settings' | 'support' | 'none') => ({ kind: 'run_limit' as const, limitUSD: 0.1, needUSD: 0.12, ...(way === undefined ? {} : { way }) });

  it('names the field where the owner changes it there', () => {
    expect(notRunReason('en', cause('settings'), SELF)).toBe('The limit per run of $0.10 is too low for the first step of this workflow (up to $0.12). You can change it under Settings → Limits, in the field “Per conversation or run”.');
    expect(notRunReason('de', cause('settings'), SELF)).toBe('Die Grenze pro Lauf von $0.10 reicht nicht für den ersten Schritt dieses Workflows (bis zu $0.12). Ändern lässt sie sich unter Einstellungen → Limits, im Feld „Pro Gespräch oder Lauf“.');
  });

  it('names support where the plan sets it', () => {
    expect(notRunReason('en', cause('support'), SELF)).toBe('The limit per run of $0.10 is too low for the first step of this workflow (up to $0.12). The limit is set for this instance. To change it, write to support@lynox.ai.');
    expect(notRunReason('de', cause('support'), SELF)).toBe('Die Grenze pro Lauf von $0.10 reicht nicht für den ersten Schritt dieses Workflows (bis zu $0.12). Das Limit ist für diese Instanz festgelegt. Willst du es ändern, schreib an support@lynox.ai.');
  });

  it('names no way out where the environment sets it', () => {
    expect(notRunReason('en', cause('none'), SELF)).toBe('The limit per run of $0.10 is too low for the first step of this workflow (up to $0.12).');
    expect(notRunReason('de', cause('none'), SELF)).toBe('Die Grenze pro Lauf von $0.10 reicht nicht für den ersten Schritt dieses Workflows (bis zu $0.12).');
  });

  it('names the field for a cause kept before the way was', () => {
    expect(notRunReason('en', cause(), SELF)).toBe(notRunReason('en', cause('settings'), SELF));
  });

  it('keeps the way with the stored cause, and reads it back', () => {
    const stored = storedNotRunCause(cause('support'), { managed: true, selfHosted: false, watch: false, resetAt: () => NOW });
    expect(stored.cause).toEqual({ kind: 'run_limit', limitUSD: 0.1, needUSD: 0.12, way: 'support' });
    expect(parseStoredNotRunCause(JSON.parse(JSON.stringify(stored.cause)))).toEqual({ kind: 'run_limit', limitUSD: 0.1, needUSD: 0.12, way: 'support' });
    expect(parseStoredNotRunCause({ kind: 'run_limit', limitUSD: 0.1, needUSD: 0.12 })).toEqual({ kind: 'run_limit', limitUSD: 0.1, needUSD: 0.12 });
    expect(parseStoredNotRunCause({ kind: 'run_limit', limitUSD: 0.1, needUSD: 0.12, way: 'elsewhere' })).toBeNull();
    expect(parseStoredNotRunCause({ kind: 'run_limit', limitUSD: 0.1, needUSD: 0.12, way: 'none', more: 1 })).toBeNull();
    // A pair lynox never writes: support on a self-hosted instance, no way out on a hosted one.
    const row = (way: string, managed: boolean, selfHosted: boolean) => storedRunCause({ last_run_status: 'not_run', last_run_cause: JSON.stringify({ kind: 'not_run', cause: { kind: 'run_limit', limitUSD: 0.1, needUSD: 0.12, way }, managed, selfHosted }) });
    expect(row('support', false, true)).toBeNull();
    expect(row('none', true, false)).toBeNull();
    expect(row('support', true, false)).toEqual({ kind: 'not_run', cause: { kind: 'run_limit', limitUSD: 0.1, needUSD: 0.12, way: 'support' }, managed: true, selfHosted: false });
    expect(row('none', false, true)).toEqual({ kind: 'not_run', cause: { kind: 'run_limit', limitUSD: 0.1, needUSD: 0.12, way: 'none' }, managed: false, selfHosted: true });
  });
});

describe('a run the limit per run stopped after a step, as its card says it', () => {
  const stop = (way?: 'settings' | 'support' | 'none'): LimitStopRunCause => ({
    kind: 'limit_stop', limit: 'run', capUSD: 0.5, spentUSD: 0.42, stepsDone: 1, stepsTotal: 3, own: false, selfHosted: way !== 'support', ...(way === undefined ? {} : { way }),
  });
  const LEAD_EN = 'Stopped after step 1 of 3: the next step would have gone over the limit per run of $0.50. Up to then the run cost $0.42. The result of step 1 is kept, lynox does not catch up on the other steps.';
  const LEAD_DE = 'Nach Schritt 1 von 3 angehalten: Der nächste Schritt hätte die Grenze pro Lauf von $0.50 überschritten. Bis dahin hat der Lauf $0.42 gekostet. Das Ergebnis von Schritt 1 bleibt erhalten, die übrigen Schritte holt lynox nicht nach.';

  it('names the field, support or nothing, by the way kept with it', () => {
    expect(limitStopCard('en', stop('settings'), NOW)).toBe(`${LEAD_EN} You can change it under Settings → Limits, in the field “Per conversation or run”.`);
    expect(limitStopCard('de', stop('settings'), NOW)).toBe(`${LEAD_DE} Ändern lässt sie sich unter Einstellungen → Limits, im Feld „Pro Gespräch oder Lauf“.`);
    expect(limitStopCard('en', stop('support'), NOW)).toBe(`${LEAD_EN} The limit is set for this instance. To change it, write to support@lynox.ai.`);
    expect(limitStopCard('de', stop('support'), NOW)).toBe(`${LEAD_DE} Das Limit ist für diese Instanz festgelegt. Willst du es ändern, schreib an support@lynox.ai.`);
    expect(limitStopCard('en', stop('none'), NOW)).toBe(LEAD_EN);
    expect(limitStopCard('de', stop('none'), NOW)).toBe(LEAD_DE);
  });

  it('reads the way back, and only for the limit per run', () => {
    const raw = JSON.parse(JSON.stringify(stop('none'))) as unknown;
    expect(parseLimitStopRunCause(raw)).toEqual(stop('none'));
    expect(parseLimitStopRunCause(JSON.parse(JSON.stringify(stop())))).toEqual(stop());
    expect(parseLimitStopRunCause({ ...stop(), way: 'elsewhere' })).toBeNull();
    // A pair lynox never writes: support on a self-hosted instance, no way out on a hosted one.
    expect(parseLimitStopRunCause({ ...stop('support'), selfHosted: true })).toBeNull();
    expect(parseLimitStopRunCause({ ...stop('none'), selfHosted: false })).toBeNull();
    expect(parseLimitStopRunCause({ ...stop('settings'), selfHosted: false })).toEqual({ ...stop('settings'), selfHosted: false });
    expect(parseLimitStopRunCause({ kind: 'limit_stop', limit: 'daily', capUSD: 5, spentUSD: 1, stepsDone: 1, stepsTotal: 2, own: false, selfHosted: true, resetAtMs: 1, way: 'none' })).toBeNull();
  });
});

describe('an event the limit per run did not let start, as the trigger\'s page and push say it', () => {
  const HEAD_EN = 'the limit per run was too low for this workflow\'s first step, so it did nothing. lynox does not make up this run.';
  const HEAD_DE = 'Die Grenze pro Lauf reichte nicht für den ersten Schritt dieses Workflows, darum hat er nichts getan. lynox holt diesen Lauf nicht nach.';
  const en = WORKER_NOTICES.en;
  const de = WORKER_NOTICES.de;

  it('names the field as stored where the owner changes it there', () => {
    expect(shownEventReason(en, 'failed', EVENT_RUN_LIMIT_NOT_STARTED, { limitsWay: 'settings' })).toBe(`${HEAD_EN} You can change the limit under Settings → Limits, in the field “Per conversation or run”.`);
    expect(shownEventReason(de, 'failed', EVENT_RUN_LIMIT_NOT_STARTED, { limitsWay: 'settings' })).toBe(`${HEAD_DE} Ändern lässt sich die Grenze unter Einstellungen → Limits, im Feld „Pro Gespräch oder Lauf“.`);
    expect(shownEventReason(en, 'failed', EVENT_RUN_LIMIT_NOT_STARTED)).toBe(EVENT_RUN_LIMIT_NOT_STARTED);
  });

  it('names support where the plan sets it', () => {
    expect(shownEventReason(en, 'failed', EVENT_RUN_LIMIT_NOT_STARTED, { limitsWay: 'support' })).toBe(`${HEAD_EN} The limit is set for this instance. To change it, write to support@lynox.ai.`);
    expect(shownEventReason(de, 'failed', EVENT_RUN_LIMIT_NOT_STARTED, { limitsWay: 'support' })).toBe(`${HEAD_DE} Das Limit ist für diese Instanz festgelegt. Willst du es ändern, schreib an support@lynox.ai.`);
  });

  it('names no way out where the environment sets it', () => {
    expect(shownEventReason(en, 'failed', EVENT_RUN_LIMIT_NOT_STARTED, { limitsWay: 'none' })).toBe(HEAD_EN);
    expect(shownEventReason(de, 'failed', EVENT_RUN_LIMIT_NOT_STARTED, { limitsWay: 'none' })).toBe(HEAD_DE);
  });

  it('leaves every other reason as it is said', () => {
    const other = en.eventReason('the daily or monthly AI budget was used up. lynox does not make up for it. Make any change by hand or in a chat. Later events run again the next day or the next month.');
    expect(eventReasonSaid(en, 'the daily or monthly AI budget was used up. lynox does not make up for it. Make any change by hand or in a chat. Later events run again the next day or the next month.', 'none')).toBe(other);
  });

  it('counts its way-out sentence as part of a result, never as one of lynox\'s whole results', () => {
    expect(engineRunResults().has(en.eventRunLimitWay)).toBe(false);
    expect(engineRunResults().has(de.eventRunLimitWay)).toBe(false);
  });

  it('is pushed with the same way', () => {
    expect(en.eventsNotRun(1, eventReasonSaid(en, EVENT_RUN_LIMIT_NOT_STARTED, 'support'))).toBe(`An event was not run: ${HEAD_EN} The limit is set for this instance. To change it, write to support@lynox.ai.`);
    expect(de.eventsNotRun(2, eventReasonSaid(de, EVENT_RUN_LIMIT_NOT_STARTED, 'none'))).toBe(`2 Ereignisse wurden nicht ausgeführt: ${HEAD_DE}`);
  });
});

describe('a run the limit per run stopped, as the calling model reads it', () => {
  const stop = { limit: 'run' as const, capUSD: 0.5, stepsDone: 1, stepsTotal: 3, spentUSD: 0.42 };
  const HEAD = 'Stopped at a spending limit after step 1 of 3. This is not a failure: the next step would have gone over ';
  const TAIL = 'Up to then the run cost $0.42. The steps that finished keep their results; lynox did not run the others and does not catch up on them. Do not run the workflow again now, it would stop at the same limit. Tell the user, and ';

  it('names the field only where the owner changes it there', () => {
    expect(limitStopForCaller(stop, 'settings')).toBe(`${HEAD}the limit per run (the field "Per conversation or run") of $0.50. ${TAIL}that the limit can be changed under Settings → Limits.`);
    expect(limitStopForCaller(stop, 'support')).toBe(`${HEAD}the limit per run of $0.50. ${TAIL}that the limit is set for this instance and can be changed by writing to support@lynox.ai.`);
    expect(limitStopForCaller(stop, 'none')).toBe(`${HEAD}the limit per run of $0.50. Up to then the run cost $0.42. The steps that finished keep their results; lynox did not run the others and does not catch up on them. Do not run the workflow again now, it would stop at the same limit. Tell the user.`);
  });

  it('takes the way from the instance when none is given', () => {
    setPersistentCaps({ setByEnv: ['session'] });
    expect(limitStopForCaller(stop)).toBe(limitStopForCaller(stop, 'none'));
  });
});
