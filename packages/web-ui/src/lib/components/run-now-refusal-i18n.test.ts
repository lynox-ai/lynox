import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * The wire between the engine's refusal CODE and a sentence the owner can read.
 *
 * `POST /api/triggers/:id/run` answers several different 409s — a run in flight, a trigger
 * parked on a question, a plan waiting for the owner's confirmation, a plan that starts on
 * events, a paused plan — and they want different next moves. The engine tells them apart
 * with a `code` in the body; a code the view does not know gets a line that claims nothing.
 *
 * ⛔ WHY THIS FILE EXISTS. The view's 409 branch showed ONE fixed string and never read
 * the body, so the second sentence was composed in `http-api.ts` and shown to nobody: the
 * owner of a parked trigger was told "Trigger läuft bereits." about a run that was not
 * running. A review round found it by reading the only caller. The engine half and the
 * view half have to AGREE, and a behavioural test of either alone cannot see the
 * disagreement — which is the same reason, and the same instrument, as
 * `cap-note-i18n.test.ts` beside it.
 *
 * Source-level because a Svelte component cannot be imported in vitest (the root config
 * has no svelte plugin).
 *
 * ⚠ What this does NOT check: that the toast is shown, or that the German and the English
 * say the same thing — the second is a reading, and both languages are written natively
 * here rather than translated from one another.
 */
const HERE = fileURLToPath(new URL('.', import.meta.url));
const VIEW = readFileSync(`${HERE}TriggersView.svelte`, 'utf8');
const I18N = readFileSync(`${HERE}../i18n.svelte.ts`, 'utf8');
const ROUTE = readFileSync(`${HERE}../../../../../src/server/http-api.ts`, 'utf8');
// The view's 409 branch hands the body to this helper; the switch on the code lives there.
const UTIL = readFileSync(`${HERE}../utils/run-now-refusal.ts`, 'utf8');

/** The Run-now route's handler, from its registration to the end of its handler. */
function runRoute(): string {
  const start = ROUTE.indexOf("'POST', '/api/triggers/:id/run', async");
  expect(start, 'the Run-now route is still there').toBeGreaterThan(-1);
  return ROUTE.slice(start, ROUTE.indexOf('}, OWN));', start));
}

/**
 * The codes of every 409 in a handler, and how many 409s it has. A 409 whose code this reads
 * no literal for (none at all, or one in a variable) is counted but not read, so the counts
 * differ.
 */
function conflictCodes(handler: string): { codes: string[]; conflicts: number } {
  // The code is the literal right before the statement's end, or before one last argument
  // with no quote and no call in it: a quoted word inside the message (`f(x, 'y', z)`) is
  // not read as one.
  const codes = [...handler.matchAll(/errorResponse\(res, 409, [^;]*?, '([a-z_]+)'(?:, [^;'()]*)?\);/g)].map((m) => m[1]!);
  return { codes, conflicts: handler.split('errorResponse(res, 409,').length - 1 };
}

/** A string array declared in the helper, read from its source. */
function listIn(name: string): string[] {
  const m = new RegExp(`export const ${name}(?:: readonly string\\[\\])? = \\[([^\\]]*)\\]`).exec(UTIL);
  expect(m, `${name} is declared`).not.toBeNull();
  return [...m![1]!.matchAll(/'([a-z_]+)'/g)].map((x) => x[1]!);
}

describe('the Run-now refusal reaches its owner', () => {
  it('the engine sends a code, the view switches on it, and both languages have the line', () => {
    // The engine half, asserted on the MECHANISM rather than the spelling: an earlier
    // version of this line matched the literal `code: 'awaiting_answer'` in a hand-built
    // body, and it broke the moment the route was corrected to go through
    // `errorResponse` — which is where masking and capping live. What has to hold is
    // that the refusal carries the code at all, and that the one emitter supports it.
    expect(ROUTE, 'the refusal has to pass a code').toMatch(/errorResponse\([^)]*'awaiting_answer'\)/);
    expect(ROUTE, 'and the single emitter has to carry one through').toMatch(/function errorResponse\([^)]*code\?: string/);
    // The view half: it reads the body and branches. Asserting the branch rather than
    // the mere presence of the word — a key named in a comment would satisfy a
    // substring check while the handler still showed one fixed string.
    expect(VIEW).toMatch(/res\.status === 409\)\s*\{[\s\S]{0,800}?const body: unknown = await res\.json\(\)[^;]*;\s*addToast\(runNowRefusalText\(body, /);
    expect(UTIL).toMatch(/case 'awaiting_answer':\s*return t\('triggers\.run_awaiting_answer'\);/);
    // And the key exists in both languages, or the branch renders a raw key.
    const line = /'triggers\.run_awaiting_answer':\s*\{([\s\S]*?)\},/.exec(I18N);
    expect(line, 'the i18n entry has to exist at all').not.toBeNull();
    expect(line![1]).toMatch(/\bde:\s*'[^']{20,}'/);
    expect(line![1]).toMatch(/\ben:\s*'[^']{20,}'/);
  });

  it('a start refused before the owner confirms the plan has its own line, not "could not start"', () => {
    // The refusal is on purpose: a reminder or a backup started by hand before the stamp
    // would be its real result. The engine says so with a code on the 403; the view must
    // read it, or the person who set the plan up is told the start failed.
    expect(ROUTE, 'the refusal has to pass a code').toMatch(/errorResponse\(res, 403, [^)]*'no_hand_test'\)/);
    expect(VIEW).toMatch(/res\.status === 403\)[\s\S]{0,400}?res\.json\(\)[\s\S]{0,200}?code === 'no_hand_test'\) addToast\(t\('triggers\.run_needs_stamp'\)/);
    const line = /'triggers\.run_needs_stamp':\s*\{([\s\S]*?)\},/.exec(I18N);
    expect(line, 'the i18n entry has to exist at all').not.toBeNull();
    expect(line![1]).toMatch(/\bde:\s*'[^']{20,}'/);
    expect(line![1]).toMatch(/\ben:\s*'[^']{20,}'/);
    // The positive control: any other 403 (another person's plan) still reads as a failed
    // start, so the branch has a second answer and does not swallow every refusal.
    expect(VIEW).toMatch(/code === 'no_hand_test'\) addToast\([^;]*;\s*else addToast\(t\('triggers\.run_failed'\), 'error'\)/);
  });

  it('every 409 of the route has a line of its own or stands on the fallback list on purpose', () => {
    // The view once showed "already running" for every code it did not name, so each code the
    // route gained read as a run in flight. The list in the helper is bound to the route here:
    // a code the route adds fails this test until it gets a line or is put on the fallback list.
    const { codes, conflicts } = conflictCodes(runRoute());
    expect(conflicts, 'the route still answers with 409s').toBeGreaterThan(0);
    // Every 409 carries a code this can read: one without would reach the neutral line unseen.
    expect(codes.length, 'a 409 in the Run-now route carries no literal code').toBe(conflicts);
    const lines = listIn('RUN_NOW_409_LINES');
    const fallback = listIn('RUN_NOW_409_FALLBACK');
    expect(new Set(codes)).toEqual(new Set([...lines, ...fallback]));
    // A code is on one list, never both: on the fallback list it would read as handled there.
    expect(lines.filter((code) => fallback.includes(code)), 'a code on both lists').toEqual([]);
    // A line of its own is a case in the switch, mapped to a key that exists in both languages.
    for (const code of lines) expect(UTIL, `the helper has a case for ${code}`).toContain(`case '${code}':`);
    // The view hands the helper what it knows of the row: who set a paused plan up, whether
    // the row offers "Stop run", whether the reader is the owner who confirms plans, and
    // whether it is a bulk run's trigger, approved in the run's preview.
    expect(VIEW).toContain('runNowRefusalText(body, { pausedWho: trigger.paused_who, stoppable: trigger.stoppable === true, ownerActs, bulk: (trigger.effect ?? \'\').startsWith(\'bulk_\') })');
    // And "already running" is the line of that one code, not of the default.
    expect(UTIL).toMatch(/case 'already_running':\s*return t\('triggers\.run_already'\);/);
    expect(UTIL).toMatch(/default:\s*return t\('triggers\.run_not_started'\);/);
    for (const key of ['triggers.run_already', 'triggers.run_awaits_stamp', 'triggers.run_on_events', 'triggers.run_not_started', 'triggers.confirm_owner_only_notice']) {
      const line = new RegExp(`'${key.replace(/\./g, '\\.')}':\\s*\\{([\\s\\S]*?)\\},`).exec(I18N);
      expect(line, `${key} has to exist`).not.toBeNull();
      expect(line![1], `${key} de`).toMatch(/\bde:\s*'[^']{10,}'/);
      expect(line![1], `${key} en`).toMatch(/\ben:\s*["'][^"']{10,}["']/);
    }
  });

  it('control: the reader of the route catches a 409 without a code', () => {
    const read = conflictCodes("errorResponse(res, 409, 'a', 'x_y'); errorResponse(res, 409, `b ${c}`, undefined, { c }); errorResponse(res, 409, f(g['h']!), 'z'); errorResponse(res, 409, m(x, 'w'), codeVar); errorResponse(res, 409, m(x, 'u', y), codeVar); errorResponse(res, 409, 'd', 'v', { e });");
    expect(read).toEqual({ codes: ['x_y', 'z', 'v'], conflicts: 6 });
  });

  it('a wait on another person\'s test question has its own code, and the view names the tester from it', () => {
    // The engine half: its own code, and the address in its own field rather than in the text.
    expect(ROUTE).toMatch(/errorResponse\(res, 409, '[^']+', 'awaiting_hand_test', outcome\.tester !== undefined \? \{ tester: outcome\.tester \} : undefined\)/);
    // The view half: it switches on that code and builds the line from the body's tester and
    // whether this row offers "Stop run" now.
    // Anchored on the code read from the body, not on the fetch, so a comment in between does
    // not move it out of reach.
    expect(UTIL).toMatch(/case 'awaiting_hand_test':\s*return handTestWaitText\(testerOf\(body\), row\.stoppable\);/);
    expect(VIEW).toMatch(/runNowRefusalText\(body, \{[^}]*stoppable: trigger\.stoppable === true/);
    for (const key of ['triggers.run_awaiting_hand_test', 'triggers.run_awaiting_hand_test_anon', 'triggers.run_awaiting_hand_test_stop']) {
      const line = new RegExp(`'${key.replace(/\./g, '\\.')}':\\s*\\{([\\s\\S]*?)\\},`).exec(I18N);
      expect(line, `${key} has to exist`).not.toBeNull();
      expect(line![1]).toMatch(/\bde:\s*'[^']{20,}'/);
      expect(line![1]).toMatch(/\ben:\s*'[^']{20,}'/);
    }
  });
});
