/**
 * Tests for scripts/gate-record.mjs.
 *
 * The guard's whole claim is that it turns a recurring process failure into a
 * hard stop. That claim is worth exactly as much as these tests: a guard that
 * passes everything is indistinguishable from no guard, and it is WORSE, because
 * a green check reads as verification.
 *
 * So each test names the thing that would otherwise slip through.
 */
import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync, readdirSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
// @ts-expect-error — plain ESM CLI, no type declarations by design.
import { evaluate, extractRecord, requiredGates, isQuotedPath, SECURITY_PATHS, LEGAL_APPROVERS, approvedVerdict, signOffErrors, registerIdLines, withoutRegisterIds, readEventPr, openWorkWarnings, parseCommits, roundResultErrors, repoVisibility, openFiledCount, REVIEW_FORMAT, proseOpenCountLines, uxOwed, uxErrors, uxJsonKeyChanges, uxConfirmBlocks, UX_SELF_PATH, UX_LINE_MARK, deltaRangeErrors, deltaPredates, DELTA_LINE_MARK, DELTA_RANGE, DELTA_REWRITE_SUFFIX, DELTA_REWRITE_NOTICE, securityModelPredates, securityModelErrors, SECURITY_MODEL_MARK, SECURITY_MODELS, SECURITY_LINE_MAX, wrongRunErrors, OTHER_REPO_MARKER, agentAwarenessOwed, agentAwarenessWarnings, commandText, logLines, CAP_EXEMPT_CLASSES, capExemptErrors, capRoundPredates, CAP_ROUND_MARK } from '../scripts/gate-record.mjs';

const HEAD = 'abc1234def5678901234567890abcdef12345678';

/** A record that should pass, so each test can spoil exactly one thing. */
function record(over: Record<string, string> = {}): string {
  const f = {
    head: HEAD.slice(0, 8),
    gates: 'code-review, delta',
    review: '1 opus round, no findings',
    delta: 'clean',
    mutations: '12 killed, 0 survived',
    closes: 'none',
    ...over,
  };
  const body = Object.entries(f)
    .filter(([, v]) => v !== '')
    .map(([k, v]) => `${k}: ${v}`)
    .join('\n');
  return `## Summary\n\nSomething.\n\n\`\`\`gate-record\n${body}\n\`\`\`\n`;
}

const CODE = ['src/core/agent.ts'];

/**
 * A throwaway git repo whose one commit predates both the `ux:` line and the `delta:` range: a
 * CLI test about something else passes `--base <sha>` and runs there, so the bare `delta: clean`
 * of `record()` still counts. Returns the dir (to remove) and the commit.
 */
function oldBase(): { dir: string; sha: string } {
  const dir = mkdtempSync(join(tmpdir(), 'gr-old-'));
  const g = (...a: string[]) => {
    const r = spawnSync('git', a, { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
    if (r.status !== 0) throw new Error(r.stderr);
    return r.stdout.trim();
  };
  g('init', '-q');
  g('config', 'user.email', 't@example.invalid');
  g('config', 'user.name', 't');
  g('config', 'commit.gpgsign', 'false');
  mkdirSync(join(dir, 'scripts'));
  writeFileSync(join(dir, 'scripts/gate-record.mjs'), '// a gate-record from before the ux line and the delta range\n');
  g('add', '-A');
  g('commit', '-q', '-m', 'old');
  return { dir, sha: g('rev-parse', 'HEAD') };
}
/** A file the SECURITY path map covers, so the `security` gate becomes due. Asserted below rather
 *  than assumed: a test that silently stopped owing the gate would pass for the wrong reason. */
const SEC = ['src/core/secret-store.ts'];


describe('gate-record — the SHA pin', () => {
  it('accepts a record taken at this head', () => {
    expect(evaluate({ body: record(), head: HEAD, files: CODE })).toMatchObject({ ok: true });
  });

  it('REJECTS a record taken at an earlier head', () => {
    // The failure this guard exists for: the gates ran, then three more commits
    // landed and nobody re-ran them. Every other check in the record still reads
    // true — they were true, about code that is no longer what merges.
    const v = evaluate({ body: record({ head: 'deadbee' }), head: HEAD, files: CODE });
    expect(v.ok).toBe(false);
    expect(v.errors.join(' ')).toContain('Commits landed after the gates ran');
  });

  it('rejects a SHA prefix too short to identify a commit', () => {
    // `a` is a prefix of almost everything; without a floor the pin is decorative.
    const v = evaluate({ body: record({ head: HEAD.slice(0, 4) }), head: HEAD, files: CODE });
    expect(v.ok).toBe(false);
  });

  it('rejects a record with no head at all', () => {
    const v = evaluate({ body: record({ head: '' }), head: HEAD, files: CODE });
    expect(v.ok).toBe(false);
    expect(v.errors.join(' ')).toContain('`head:`');
  });

  it('accepts the same SHA in upper case', () => {
    // A false red on a legitimate PR is how a guard earns a bypass and then a
    // deletion. Some tools echo SHAs upper-cased; it is the same commit.
    expect(evaluate({ body: record({ head: HEAD.slice(0, 8).toUpperCase() }), head: HEAD, files: CODE }).ok).toBe(true);
  });

  it('tells a placeholder apart from a stale SHA', () => {
    // Both are red, but the instruction differs: one says "fill this in", the
    // other says "your gates are older than your code". Collapsing them sends
    // the reader looking for commits that do not exist.
    const v = evaluate({ body: record({ head: '<short SHA>' }), head: HEAD, files: CODE });
    expect(v.ok).toBe(false);
    expect(v.errors.join(' ')).toContain('not a commit SHA');
    expect(v.errors.join(' ')).not.toContain('Commits landed');
  });
});

describe('gate-record — the record itself', () => {
  it('rejects a PR body with no record', () => {
    const v = evaluate({ body: '## Summary\n\nJust a description.\n', head: HEAD, files: CODE });
    expect(v.ok).toBe(false);
    expect(v.errors.join(' ')).toContain('no gate record');
  });

  it('does not see a record hidden inside an HTML comment', () => {
    // GitHub renders no HTML comment, so such a record is invisible to every
    // human who opens the PR while satisfying the check — the durable record
    // evaporates and the tick stays green. It is one missing `-->` away in the
    // template, where the instructions sit directly above the block.
    const v = evaluate({ body: `<!--\n${record()}\n-->`, head: HEAD, files: CODE });
    expect(v.ok).toBe(false);
    expect(v.errors.join(' ')).toContain('no gate record');
  });

  it('does not see a record under an UNCLOSED html comment either', () => {
    // The half-closed version of the hole above, and the one its own comment
    // named: an unterminated `<!--` hides everything after it to the end of the
    // body on GitHub, while a strip that only matches well-formed pairs leaves
    // the record perfectly visible to the regex. Forgetting one `-->` bought a
    // green tick over a record nobody could read.
    const v = evaluate({ body: `<!-- forgot to close\n\n${record()}`, head: HEAD, files: CODE });
    expect(v.ok).toBe(false);
    expect(v.errors.join(' ')).toContain('no gate record');
  });

  it('is not fooled by prose that MENTIONS the comment syntax AROUND the record', () => {
    // The other direction, and the one that costs trust: a PR whose body
    // discusses this guard had its real record stripped, because any `<!--`
    // anywhere opened a strip that a later `-->` closed. A false red teaches
    // people to route around the check.
    //
    // The two mentions must straddle the record. With both on the same side the
    // strip removes only the prose between them and the record survives — so a
    // test written that way passes against the very implementation it exists to
    // rule out. (Found by mutating the line, not by reading it.)
    const body = 'An HTML comment opens with `<!--`.\n\n'
      + record()
      + '\n…and closes with `-->`.\n';
    expect(evaluate({ body, head: HEAD, files: CODE }).ok).toBe(true);
  });

  it('reads a record from a body written in a browser (CRLF)', () => {
    // GitHub's web editor writes `\r\n`. The opener required a bare `\n`, so
    // every browser-authored PR reported "no gate record" while displaying one —
    // the widest false red this guard could have shipped with.
    const body = record().replace(/\n/g, '\r\n');
    expect(evaluate({ body, head: HEAD, files: CODE }).ok).toBe(true);
  });

  it('does not accept a record whose OPENING fence is indented', () => {
    const indented = record().split('\n').map((l) => (l ? '    ' + l : l)).join('\n');
    expect(evaluate({ body: indented, head: HEAD, files: CODE }).ok).toBe(false);
  });

  it('does not accept a record whose CLOSING fence is indented', () => {
    // Pins the closing anchor specifically. Indenting the whole block kills the
    // opener, so that test passes with the closing fence unanchored — it proved
    // half of what it looked like it proved. Here the opener is untouched.
    const body = record().replace(/\n```\n$/, '\n    ```\n');
    expect(evaluate({ body, head: HEAD, files: CODE }).ok).toBe(false);
  });

  it('rejects TWO records rather than picking one', () => {
    // Two blocks are two claims. Reading the first silently is how a stale
    // record survives an edit that was meant to replace it.
    const v = evaluate({ body: record() + '\n' + record({ head: 'deadbee' }), head: HEAD, files: CODE });
    expect(v.ok).toBe(false);
    expect(v.errors.join(' ')).toContain('one');
  });

  it('rejects a delta round that did not come back clean', () => {
    for (const delta of ['dirty', 'pending', 'n/a', '']) {
      expect(evaluate({ body: record({ delta }), head: HEAD, files: CODE }).ok).toBe(false);
    }
  });

  it('rejects a surviving mutation', () => {
    const v = evaluate({ body: record({ mutations: '9 killed, 1 survived' }), head: HEAD, files: CODE });
    expect(v.ok).toBe(false);
    expect(v.errors.join(' ')).toContain('survivor');
  });

  it('accepts an honest zero, and rejects prose in its place', () => {
    // A refactor with no behaviour change really can kill nothing. What must not
    // pass is a field that says something unparseable and reads as compliance.
    expect(evaluate({ body: record({ mutations: '0 killed, 0 survived' }), head: HEAD, files: CODE }).ok).toBe(true);
    expect(evaluate({ body: record({ mutations: 'n/a' }), head: HEAD, files: CODE }).ok).toBe(false);
    expect(evaluate({ body: record({ mutations: 'lots killed' }), head: HEAD, files: CODE }).ok).toBe(false);
  });

  // An equivalent mutant cannot be killed by any test. Without a slot it was argued in
  // prose and left out of the count; the slot is worth having only with a reason per mutant.
  describe('`mutations:` — equivalent mutants, each with a structural reason', () => {
    const E3 = 'E3: `last` is never hidden at the check because the push and `shown()` happen in one statement';
    const N7 = 'N7: every target name of REST_FIELD_NAMES is in SHOPIFY_CONTEXT_FIELDS, so the guard never decides';
    const ev = (mutations: string) => evaluate({ body: record({ mutations }), head: HEAD, files: CODE });

    it('accepts one and two equivalent mutants, each named with a reason (control)', () => {
      expect(ev(`31 killed, 0 survived, 1 equivalent (${E3})`).ok).toBe(true);
      expect(ev(`9 killed, 0 survived, 2 equivalent (${E3}; ${N7})`).ok).toBe(true);
      // Spacing is not the author's to get exactly right.
      expect(ev(`31 killed, 0 survived ,  1 equivalent  ( ${E3} ) `).ok).toBe(true);
    });

    it('refuses a count with no reasons, or fewer entries than the count', () => {
      for (const m of ['31 killed, 0 survived, 1 equivalent', '31 killed, 0 survived, 1 equivalent ()', `9 killed, 0 survived, 2 equivalent (${E3})`]) {
        const v = ev(m);
        expect(v.ok, m).toBe(false);
      }
      expect(ev('31 killed, 0 survived, 1 equivalent ()').errors.join(' ')).toContain('`<empty>` is not `<name>: <reason>`');
      expect(ev('31 killed, 0 survived, 1 equivalent').errors.join(' ')).toContain('<n> equivalent (<name>: <reason>; …)');
      expect(ev(`9 killed, 0 survived, 2 equivalent (${E3})`).errors.join(' ')).toContain('counts 2 equivalent mutant(s) and names 1');
    });

    it('refuses more entries than the count', () => {
      const v = ev(`9 killed, 0 survived, 1 equivalent (${E3}; ${N7})`);
      expect(v.ok).toBe(false);
      expect(v.errors.join(' ')).toContain('counts 1 equivalent mutant(s) and names 2');
    });

    it('refuses a result where the structure belongs, and a reason too short to name one', () => {
      for (const reason of ['no test kills it', 'it cannot be killed by any test', 'equivalent', 'the mutant is equivalent so no test can catch it', 'it cannot be killed by any test at all', 'we found no test that would kill it', '`no` `test` can `kill` `it` `at` `all`', 'guard is dead code']) {
        const v = ev(`31 killed, 0 survived, 1 equivalent (E3: ${reason})`);
        expect(v.ok, reason).toBe(false);
        expect(v.errors.join(' '), reason).toContain('does not name why');
      }
    });

    it('refuses an entry without a name, and a name given twice', () => {
      const v = ev('31 killed, 0 survived, 1 equivalent (the push and shown() happen in one statement here)');
      expect(v.ok).toBe(false);
      expect(v.errors.join(' ')).toContain('is not `<name>: <reason>`');
      const twice = ev(`9 killed, 0 survived, 2 equivalent (${E3}; ${E3})`);
      expect(twice.ok).toBe(false);
      expect(twice.errors.join(' ')).toContain('named twice');
    });

    it('refuses a reason whose words have no letter (code-review round 1)', () => {
      for (const reason of ['`` `` `` `` `` ``', '_ _ _ _ _ _', '1 2 3 4 5 6', '`no` _ 1 `test` 22 `kills`']) {
        const v = ev(`31 killed, 0 survived, 1 equivalent (E3: ${reason})`);
        expect(v.ok, reason).toBe(false);
        expect(v.errors.join(' '), reason).toContain('does not name why');
      }
    });

    it('names compare without case, and an empty trailing entry is counted as written', () => {
      const v = ev(`9 killed, 0 survived, 2 equivalent (${E3}; e${E3.slice(1)})`);
      expect(v.ok).toBe(false);
      expect(v.errors.join(' ')).toContain('named twice');
      const trailing = ev(`31 killed, 0 survived, 1 equivalent (${E3}; )`);
      expect(trailing.ok).toBe(false);
      expect(trailing.errors.join(' ')).toContain('counts 1 equivalent mutant(s) and names 2');
    });

    it('refuses `0 equivalent`, and still refuses a survivor next to an equivalent', () => {
      expect(ev('31 killed, 0 survived, 0 equivalent ()').errors.join(' ')).toContain('leave the clause out');
      const v = ev(`30 killed, 1 survived, 1 equivalent (${E3})`);
      expect(v.ok).toBe(false);
      expect(v.errors.join(' ')).toContain('survivor');
    });

    it('a malformed clause gets the message that names both forms', () => {
      const v = ev('31 killed, 0 survived, 1 equivalent: E3 is fine');
      expect(v.ok).toBe(false);
      expect(v.errors.join(' ')).toContain('<n> equivalent (<name>: <reason>; …)');
    });
  });

  it('rejects a gate name it does not know', () => {
    // A typo'd gate is a gate that did not run, claimed in a way that looks like
    // it did — the exact substitution this guard exists to stop.
    const v = evaluate({ body: record({ gates: 'code-review, delta, code-reveiw' }), head: HEAD, files: CODE });
    expect(v.ok).toBe(false);
    expect(v.errors.join(' ')).toContain('unknown gate');
  });
});

describe('gate-record — which gates a diff requires', () => {
  it('demands code-review and a delta round for any code change', () => {
    const v = evaluate({ body: record({ gates: 'code-review' }), head: HEAD, files: CODE });
    expect(v.ok).toBe(false);
    expect(v.errors.join(' ')).toContain('`delta`');
  });

  it('demands the security gate when the diff touches a trust boundary', () => {
    for (const file of [
      'src/core/data-boundary.ts',
      'src/tools/permission-guard.ts',
      'src/tools/builtin/spawn.ts',
      // Any builtin, not just spawn: every module here is a capability the model
      // can call, so changing one changes what an agent is able to do.
      'src/tools/builtin/http-request.ts',
      'src/server/http-api.ts',
    ]) {
      const v = evaluate({ body: record(), head: HEAD, files: [file] });
      expect(v.ok, file).toBe(false);
      expect(v.errors.join(' ')).toContain('`security`');
    }
  });

  it('demands it for EVERY integration module, not for the ones named auth', () => {
    // The entry used to be `/^src\\/integrations\\/.*\\/(auth|oauth)/`. Executed against
    // `git ls-tree` at core d9fed2ac it reached 3 of 72 non-test integration modules and
    // 0 of the 24 under `src/integrations/google/`, because it wants `auth` at the start
    // of a path segment and that segment starts with `google-`.
    for (const file of [
      'src/integrations/google/google-auth.ts',
      // The case that decides the SHAPE rather than the width: this file's entire
      // content is the vault slot name the Google OAuth tokens are stored under, and
      // it is imported by engine.ts and google-auth.ts. Its path contains neither
      // `auth` nor `oauth`, so no name pattern can reach it — and the next credential
      // module called `broker-mode.ts` is the same story.
      'src/integrations/google/vault-keys.ts',
      'src/integrations/google/broker-mode.ts',
      'src/integrations/mail/auth/app-password.ts',
      'src/integrations/mail/providers/imap-smtp.ts',
    ]) {
      expect(requiredGates([file]).has('security'), file).toBe(true);
    }
  });

  it('demands it for the one exit every tool grant to a child passes through', () => {
    // Added 2026-10-01 with the entry itself. The template test above derives its tokens
    // FROM this list, so it goes green either way — removing the entry has to fail
    // something, and this is that something.
    expect(requiredGates(['src/tools/resolve-tools.ts']).has('security')).toBe(true);
    // The floor's edge, named rather than implied: the registry beside it carries the
    // same allow/deny vocabulary in `scopedView` and is NOT on the list. Nothing in
    // production calls it today, which is the reason and also the thing that can change.
    expect(requiredGates(['src/tools/registry.ts']).has('security')).toBe(false);
  });

  it('demands it for the web UI login code, not only for src/', () => {
    // One file per entry, so removing any one entry fails here: the template test derives
    // its tokens from the list and stays green either way.
    for (const file of [
      'packages/web-ui/src/lib/server/auth.ts',
      'packages/web-ui/src/lib/server/public-paths.ts',
      'packages/web-ui/src/hooks.server.ts',
      'packages/web-ui/src/routes/auth/passkey/+server.ts',
      'packages/web-ui/src/routes/login/+page.server.ts',
      'packages/web-ui/src/routes/logout/+page.server.ts',
      'packages/web-ui/src/routes/app/settings/account/mobile/+page.server.ts',
      // The root page mints an owner session in demo mode (`cookies.set('lynox_session', …)`).
      'packages/web-ui/src/routes/+page.server.ts',
    ]) {
      expect(requiredGates([file]).has('security'), file).toBe(true);
    }
    // The edge, named: the root layout only reads the demo flags and sets no cookie, so it
    // stays below the floor, and so does a settings page outside `account/`.
    expect(requiredGates(['packages/web-ui/src/routes/+layout.server.ts']).has('security')).toBe(false);
    expect(requiredGates(['packages/web-ui/src/routes/app/settings/mobile/+page.ts']).has('security')).toBe(false);
  });

  it('anchors that entry at src/ — a settings PAGE about integrations is not one', () => {
    // The control for the line above: without the `^src/` anchor the widened entry
    // would swallow the web UI too. This path exists in the repository today.
    expect(
      requiredGates(['packages/web-ui/src/routes/app/settings/integrations/google/+page.ts'])
        .has('security'),
    ).toBe(false);
  });

  it('does NOT demand it for ordinary code', () => {
    expect(requiredGates(['src/core/prompts.ts']).has('security')).toBe(false);
    expect(evaluate({ body: record(), head: HEAD, files: ['src/core/prompts.ts'] }).ok).toBe(true);
  });

  it('demands the `legal` gate for the subprocessor list — despite it being markdown', () => {
    // This is the one binding text in the PUBLIC repo, and it is a .md file, so the
    // docs-only exemption would have waved through exactly the document the managed DPA
    // points customers at. Legal paths are matched before that filter.
    const gates = requiredGates(['SUBPROCESSORS.md']);
    expect(gates).not.toBeNull();
    expect([...gates].sort()).toEqual(['legal']);
  });

  it('leaves other markdown exempt — the scope is one file, not "all docs"', () => {
    expect(requiredGates(['README.md'])).toBeNull();
    expect(requiredGates(['docs/src/content/docs/setup/remote-access.md'])).toBeNull();
  });

  it('takes a sign-off with a date for the legal text, and refuses one without', () => {
    const ok = evaluate({
      body: record({ gates: 'legal', approved: 'rafael 2026-08-01', delta: '', mutations: '' }),
      head: HEAD, files: ['SUBPROCESSORS.md'],
    });
    expect(ok.ok, JSON.stringify(ok.errors)).toBe(true);

    const missing = evaluate({
      body: record({ gates: 'legal', delta: '', mutations: '' }),
      head: HEAD, files: ['SUBPROCESSORS.md'],
    });
    expect(missing.ok).toBe(false);
    // Matched on text unique to the MISSING branch — both errors mention `approved:`.
    expect(missing.errors.join(' ')).toContain('needs an `approved:` line');
    // The diff OWES the gate here, so the message says so, not that the record only names it.
    expect(missing.errors.join(' ')).toContain('this diff changes a binding customer text');
    expect(missing.errors.join(' ')).not.toContain('NAMES');

    const undated = evaluate({
      body: record({ gates: 'legal', approved: 'rafael', delta: '', mutations: '' }),
      head: HEAD, files: ['SUBPROCESSORS.md'],
    });
    expect(undated.ok).toBe(false);
    expect(undated.errors.join(' ')).toContain('ISO date');
  });

  it('refuses a PENDING sign-off for the legal text, even when it carries a date', () => {
    for (const approved of [
      'PENDING — wording not seen yet, agreed 2026-10-15',
      'pending rafael 2026-10-15',
      'pendingapproval rafael 2026-10-02',
    ]) {
      const pending = evaluate({
        body: record({ gates: 'legal', approved, delta: '', mutations: '' }),
        head: HEAD, files: ['SUBPROCESSORS.md'],
      });
      expect(pending.ok, approved).toBe(false);
      // The PENDING branch, not the date check: each value carries an ISO date.
      expect(pending.errors.join(' '), approved).toContain('says the sign-off is PENDING');
    }

    // Undated, it is still the PENDING answer, not a format complaint.
    const undated = evaluate({
      body: record({ gates: 'legal', approved: 'PENDING — not seen yet', delta: '', mutations: '' }),
      head: HEAD, files: ['SUBPROCESSORS.md'],
    });
    expect(undated.errors.join(' ')).toContain('says the sign-off is PENDING');
    expect(undated.errors.join(' ')).not.toContain('ISO date');

    // The word anywhere but at the start is not the answer.
    const named = evaluate({
      body: record({ gates: 'legal', approved: 'rafael 2026-10-15, no longer pending', delta: '', mutations: '' }),
      head: HEAD, files: ['SUBPROCESSORS.md'],
    });
    expect(named.ok, JSON.stringify(named.errors)).toBe(true);
  });

  describe('the legal sign-off, against the fixture both repos share', () => {
    // Both files live in scripts/guard-patterns/, which the private repo vendors byte-identically,
    // so its gate record runs the same predicate against the same cases.
    const fixture = JSON.parse(readFileSync(new URL('../scripts/guard-patterns/legal-sign-off.cases.json', import.meta.url), 'utf8')) as {
      approvers: string[];
      cases: { value: string; verdict: string; why: string }[];
    };

    it('lists the same approvers as the fixture', () => {
      // A name added here alone, or in the fixture alone, fails this.
      expect([...LEGAL_APPROVERS]).toEqual(fixture.approvers);
    });

    it('keeps every approver in lower case, as the name it is compared with', () => {
      // The name is lower-cased before the lookup; an entry with a capital could never match.
      for (const a of LEGAL_APPROVERS) expect(a).toBe(a.toLowerCase());
    });

    it('refuses a verdict it does not know, and nothing for `ok`', () => {
      // Fails closed: a later version of the shared reader may return a verdict this script
      // has no branch for.
      expect(signOffErrors('expired', 'rafael 2026-10-15', true).join(' ')).toContain('which this check does not know');
      expect(signOffErrors('ok', 'rafael 2026-10-15', true)).toEqual([]);
    });

    it.each(fixture.cases.map((c) => [c.value, c.verdict, c.why] as const))(
      '%j → %s (%s)', (value, verdict) => {
        expect(approvedVerdict(value)).toBe(verdict);
      },
    );

    it('blocks the merge on every verdict but `ok`, through the record', () => {
      for (const c of fixture.cases) {
        if (c.verdict === 'missing') continue;
        const r = evaluate({
          body: record({ gates: 'legal', approved: c.value, delta: '', mutations: '' }),
          head: HEAD, files: ['SUBPROCESSORS.md'],
        });
        expect(r.ok, `${JSON.stringify(c.value)}: ${JSON.stringify(r.errors)}`).toBe(c.verdict === 'ok');
      }
    });

    it('names the approvers when the line does not start with one', () => {
      const r = evaluate({
        body: record({ gates: 'legal', approved: 'ausstehend 2026-10-15', delta: '', mutations: '' }),
        head: HEAD, files: ['SUBPROCESSORS.md'],
      });
      expect(r.errors.join(' ')).toContain('does not start with who signed off');
      expect(r.errors.join(' ')).toContain(`one of: ${LEGAL_APPROVERS.join(', ')}`);
    });
  });

  it('tells an author without an `approved:` line that PENDING is a valid answer', () => {
    const missing = evaluate({
      body: record({ gates: 'legal', delta: '', mutations: '' }),
      head: HEAD, files: ['SUBPROCESSORS.md'],
    });
    expect(missing.errors.join(' ')).toContain('`approved: PENDING — <why>` is a valid answer');
  });

  it('reads the sign-off of a record that names `legal` on a diff that does not owe it', () => {
    const files = ['src/core/prompts.ts'];
    // Positive control: the same record without `legal` passes on this diff.
    expect(evaluate({ body: record(), head: HEAD, files }).ok).toBe(true);

    const unsigned = evaluate({ body: record({ gates: 'code-review, delta, legal' }), head: HEAD, files });
    expect(unsigned.ok).toBe(false);
    expect(unsigned.errors.join(' ')).toContain('the record NAMES the `legal` gate');

    const pending = evaluate({
      body: record({ gates: 'code-review, delta, legal', approved: 'PENDING — not seen yet 2026-10-15' }),
      head: HEAD, files,
    });
    expect(pending.ok).toBe(false);
    expect(pending.errors.join(' ')).toContain('says the sign-off is PENDING');

    const signed = evaluate({
      body: record({ gates: 'code-review, delta, legal', approved: 'rafael 2026-10-15' }),
      head: HEAD, files,
    });
    expect(signed.ok, JSON.stringify(signed.errors)).toBe(true);
  });

  it('characterises what the path map CANNOT see', () => {
    // Not an endorsement — a record of the floor's shape, so the next person
    // does not mistake a green check for "no security review needed".
    // core#1099 opened a real trust boundary (an excerpt of attacker-influenceable
    // text becomes a persisted, one-click-executable instruction) entirely inside
    // `src/core/agent.ts`. Listing that file would demand the gate on nearly every
    // PR, which trades a real signal for a ritual — so this passes, and judging
    // relevance by AXIS stays a human job.
    expect(requiredGates(['src/core/agent.ts']).has('security')).toBe(false);
  });

  it('needs the `security:` LINE on a listed path, not just the gate named', () => {
    // ⚠ This test used to be called "lets a security-listed path pass once the gate is claimed"
    // and asserted `ok === true` for exactly the body below. That was the old contract — naming
    // the gate was the whole obligation — and the `security:` field is what changed it, so this
    // is the witness of the change rather than a test that quietly moved.
    //
    // Both directions, because a correction is a NEW claim and not just the absence of the old
    // one: named without a line is refused, named WITH a line passes.
    const named = evaluate({
      body: record({ gates: 'code-review, delta, security' }),
      head: HEAD,
      files: ['src/core/data-boundary.ts'],
    });
    expect(named.ok).toBe(false);
    expect(named.errors.join(' ')).toMatch(/needs a `security:` line/);

    const proven = evaluate({
      body: record({ gates: 'code-review, delta, security', security: 'own round (opus), no findings' }),
      head: HEAD,
      files: ['src/core/data-boundary.ts'],
    });
    expect(proven.ok).toBe(true);
  });
});

describe('gate-record — who is exempt', () => {
  it('exempts a documentation-only diff', () => {
    const v = evaluate({ body: 'no record here', head: HEAD, files: ['docs/a.md', 'README.md'] });
    expect(v.ok).toBe(true);
  });

  it('does NOT exempt a diff that merely INCLUDES docs', () => {
    // The gap a naive "any .md present" rule leaves: ship the change, add a
    // README line, and the whole PR reads as documentation.
    const v = evaluate({ body: 'no record here', head: HEAD, files: ['docs/a.md', 'src/core/agent.ts'] });
    expect(v.ok).toBe(false);
  });

  it('does NOT exempt a diff it could not see at all', () => {
    // "No files changed" is not "only documentation changed". They were one
    // branch, so the check passed whenever the file list failed to arrive — a
    // wrong diff range, a shallow clone, a cherry-pick already in base. A guard
    // that opens when its input goes missing is worse than none: the tick still
    // appears, and it is the tick people read.
    const v = evaluate({ body: 'no record here', head: HEAD, files: [] });
    expect(v.ok).toBe(false);
    expect(v.errors.join(' ')).toContain('could not see');
  });

  it('exempts a bot, because its PRs merge through a different workflow', () => {
    const v = evaluate({ body: '', head: HEAD, files: CODE, author: 'dependabot[bot]' });
    expect(v.ok).toBe(true);
  });

  it('does NOT exempt a human whose name merely ends in "bot"', () => {
    const v = evaluate({ body: '', head: HEAD, files: CODE, author: 'talbot' });
    expect(v.ok).toBe(false);
  });
});

/**
 * The template is part of the guard, and it was the hole.
 *
 * The first version shipped `gates: code-review, delta`, `delta: clean` and
 * `mutations: 0 killed, 0 survived` pre-filled, with only `head:` blank. Passing
 * meant pasting seven hex characters — every attestation answered in advance, by
 * the same file that asks the question. A guard satisfiable by ritual is the
 * failure it exists to prevent, wearing a green tick.
 */
describe('gate-record — the shipped template does not answer its own questions', () => {
  const TEMPLATE = readFileSync(
    fileURLToPath(new URL('../.github/pull_request_template.md', import.meta.url)),
    'utf-8',
  );

  /**
   * The map is the mechanism; this template is where its INTENT is written down for
   * a human, and the two drift apart silently.
   * So the list is derived from the source rather than typed out — adding an
   * entry nobody documents turns this red.
   */
  it('names every path the security map enforces', () => {
    /** The literal head of a regex, up to its first UNESCAPED metacharacter: `\+` and
     *  `\.` are part of the path (`routes/+page.server.ts`), an unescaped `$` or `(` is not. */
    const literal = (re: RegExp): string => {
      const src = re.source.replace(/^\^/, '');
      let out = '';
      for (let i = 0; i < src.length; i++) {
        if (src[i] === '\\') { out += src[++i] ?? ''; continue; }
        if ('.*+?^$(){}|[]'.includes(src[i]!)) break;
        out += src[i];
      }
      return out;
    };
    const tokens = (SECURITY_PATHS as RegExp[]).map((re) => {
      const lit = literal(re);
      // A single-file entry (`src/core/output-guard.ts`) is named by its basename without
      // the extension in the prose; a directory entry (`src/server/`) is named in full. A
      // basename too plain to be documentation on its own (`hooks.server.ts`,
      // `+page.server.ts`) is named by its full path instead.
      if (lit.endsWith('/')) return lit;
      const base = (lit.split('/').pop() ?? lit).replace(/\..*$/, '');
      return base.includes('-') ? base : lit;
    });
    expect(tokens.length).toBe(SECURITY_PATHS.length);
    // The extractor is the suspect, and "non-empty" was not enough: `/^s/` yields
    // `"s"` and `/^src\\//` yields `"src/"`, both of which `toContain` finds in any
    // prose that mentions a path at all — coverage by substring accident. A token
    // must be specific enough to BE documentation: two path segments, or a
    // hyphenated module name.
    const specific = (t: string) => t.split('/').filter(Boolean).length >= 2 || t.includes('-');
    expect(tokens.filter((t) => !specific(t))).toEqual([]);
    // The same accident one level down: an extractor that stops at the `+` of
    // `routes/+page.server.ts` yields `packages/web-ui/src/routes/`, which the prose for
    // `routes/auth/` already contains. A token that is a prefix of another documents nothing.
    expect(tokens.filter((t) => tokens.some((u) => u !== t && u.startsWith(t)))).toEqual([]);
    for (const t of tokens) expect(TEMPLATE, t).toContain(t);
  });

  it('is REJECTED as shipped', () => {
    const v = evaluate({ body: TEMPLATE, head: HEAD, files: CODE });
    expect(v.ok).toBe(false);
  });

  it('is rejected on EVERY field, not just the blank one', () => {
    const errors = evaluate({ body: TEMPLATE, head: HEAD, files: CODE }).errors.join(' ');
    expect(errors).toContain('not a commit SHA');
    expect(errors).toContain('unknown gate');
    expect(errors).toContain('`delta:`');
    expect(errors).toContain('`mutations:`');
    // ⚠ WHAT THIS UNIQUELY BINDS is that the message ECHOES THE FIELD NAME with the author's
    // value — measured: dropping the `review: ` prefix from the echo kills this assertion and
    // nothing else. The file treats that as load-bearing elsewhere (`roundResultErrors` throws
    // when its `quoted` argument is missing, so that a message can never name no field).
    //
    // It reads `REVIEW_FORMAT`, so there is no typed second copy; and the «skeleton equals the
    // prescribed format» property it used to stand in for is now owned outright by the
    // one-string case below. An earlier version of this comment claimed to be the sole witness
    // for a half-filled field and called itself «two copies to keep in step» — both true of the
    // design before the constant existed, and stale within the commit that introduced it.
    expect(errors).toContain(`\`review: ${REVIEW_FORMAT}\``);
  });

  /**
   * ⭐ The per-FIELD half of "answers nothing in advance". The test above reads the aggregate
   * message, which goes red as long as ANY field is still a placeholder — so a single field
   * quietly pre-filled (`review: <n> opus round, no findings`) leaves it green.
   *
   * ⚠ An assertion pinning the message's echo of the template line used to stand in for this.
   * It worked, by mirroring `.github/pull_request_template.md` into a string here — two copies
   * to keep in lockstep, which is the shape this whole change exists to remove. And it covered
   * one field where the property holds for all of them.
   */
  it('⭐ every field is still refused when it is the ONLY placeholder left', () => {
    const shipped = (extractRecord(TEMPLATE) as { fields: Record<string, string> }).fields;
    // A base that PASSES, so the only thing under test is the one substituted field. It owes the
    // security gate, so `security:` is live here too — on a code diff that field is not read at
    // all and this test would silently skip it.
    const base = { gates: 'code-review, delta, security', security: 'own round (opus), no findings' };
    expect(evaluate({ body: record(base), head: HEAD, files: SEC }).ok, 'the base is not valid — every case below would pass for the wrong reason').toBe(true);
    for (const [field, line] of Object.entries(shipped)) {
      const v = evaluate({ body: record({ ...base, [field]: line }), head: HEAD, files: SEC });
      expect(v.ok, `template field \`${field}:\` is ACCEPTED as shipped — it answers its own question`).toBe(false);
    }
  });

  /**
   * ⭐ THE MECHANISM for the two copies this change fixed BY HAND, which is the same omission it
   * exists to repair one level up: a correction without a guard is prose, and prose loses.
   * Measured before this test existed — reverting either copy to the refused form left all 143
   * tests green, so the author-facing description could drift straight back.
   *
   * ⚠ It sweeps for the refused LITERAL rather than comparing each copy to the constant, because
   * the copies are not all the same shape: the template's skeleton and its field description
   * carry the whole format, the script's docblock carries only its head. One absolute rule covers
   * every shape: **the two PRESCRIBING surfaces contain no example of the refused form at all.**
   *
   * That is why the script's docblock no longer tells the story — a sweep with an exception is a
   * sweep somebody widens. This FILE may describe the defect freely and does; it prescribes
   * nothing, and nobody copies a test comment into a PR body. The scope is the point, not an
   * oversight: `expect(TEST_FILE).not.toContain(...)` would be the wrong rule.
   */
  it('⭐ neither prescribing surface carries an example of the refused form', () => {
    const SCRIPT = readFileSync(
      fileURLToPath(new URL('../scripts/gate-record.mjs', import.meta.url)),
      'utf-8',
    );
    // ⚠ ONE value feeds both the sweep and its control. A previous version built `refused` from
    // the constant, asserted THAT, and then grepped a separately typed `'round(s)'` — so the
    // literal actually swept was covered by nothing, and weakening it to `'ROUND(S)'` passed
    // silently. Measured. The sweep greps the bare marker rather than the whole format on
    // purpose: the script's docblock carried only the format's HEAD, so a whole-format
    // `not.toContain` would have missed it.
    const PLURAL = 'round(s)';

    // ⚠ THE PREMISE, and it needs the pair. Asserting only that the record is refused is two
    // causes for one observation — a stale `head:` refuses it too. So: refused WITH the
    // parenthesised plural, accepted with the form the skeleton teaches, same base record.
    expect(evaluate({ body: record({ review: `1 opus ${PLURAL}, no findings` }), head: HEAD, files: CODE }).ok,
      'the grammar now ACCEPTS the parenthesised plural — this sweep guards nothing').toBe(false);
    expect(evaluate({ body: record({ review: '1 opus round, no findings' }), head: HEAD, files: CODE }).ok,
      'the base record is broken for some other reason, so the refusal above proves nothing').toBe(true);

    // ⚠ Each surface carries its OWN token, and each token is absent from the other. A shared
    // one does not identify anything: with `gate-record` for both, pointing the script read at
    // the template left all 145 green — the guard satisfied, the template swept twice and the
    // script never swept at all. Measured, and silent, which is the direction that matters.
    //
    // ⚠ And each token is STRUCTURAL, not prose: the fence is what `extractRecord` parses, the
    // export is the declaration this file imports at the top. Structural does NOT mean unloseable,
    // and an earlier version of this comment claimed it did — «it cannot vanish while the test
    // compiles» was wrong, and wrong in the expensive direction, because it promised an absence of
    // false reds. `const REVIEW_FORMAT = …; export { REVIEW_FORMAT }` compiles, imports fine, and
    // deletes the token: this guard CAN red while the sweep is reading the right file. What is
    // true is the narrower thing — the message names the token, so that red costs one second to
    // diagnose. Prose would be worse, not better: the script keeps the string `gate-record` out of
    // its own code (it assembles `MARK` from parts), so every occurrence there is a COMMENT, and
    // the comments in that file are rewritten most commits. Measured: rewording those five
    // comments reds a comment-anchored guard while the sweep reads the right file.
    const surfaces: Array<[string, string, string]> = [
      ['the PR template', TEMPLATE, '```gate-record'],
      ['scripts/gate-record.mjs', SCRIPT, 'export const REVIEW_FORMAT'],
    ];

    // ⚠ The property that makes a token IDENTIFY its surface, asserted instead of entrusted to the
    // choice of value: a token must be ABSENT from every other surface. Without this the whole
    // repair has no witness — set both tokens back to the shared `gate-record` and all 145 stay
    // green while the hole described above is silently restored. Measured, both directions: each
    // token occurs exactly once in its own surface and zero times in the other.
    for (const [label, , token] of surfaces) {
      for (const [otherLabel, otherText] of surfaces) {
        if (otherLabel === label) continue;
        expect(
          otherText,
          `the token chosen for ${label} (\`${token}\`) also occurs in ${otherLabel}, so it cannot tell the two reads apart — a shared token satisfies this guard without identifying anything`,
        ).not.toContain(token);
      }
    }

    for (const [label, text, token] of surfaces) {
      expect(text, `the sweep is not reading ${label} — it found no \`${token}\``).toContain(token);
      expect(text, `${label} contains an example of the form the grammar refuses — an author who reads it writes a record that fails`)
        .not.toContain(PLURAL);
    }
    // ⚠ The marker itself, pinned directly. It used to be checked by asserting a whole format
    // derived from it — which was a SECOND typed format literal, and a format tripwire sitting in
    // a test about something else, which is exactly what the named pin below exists to replace.
    // Measured: this form still kills every change to the marker, with a message that names the
    // subject instead of printing two near-identical formats, and it takes the sweep test out of
    // the red set when the CONSTANT drifts.
    //
    // ⚠ It is load-bearing for the premise pair above too, not just for the grep: change the
    // marker to something absent from both surfaces and the pair stays green on its own (the
    // negative leg still refuses, the positive still passes, the grep finds nothing). Measured —
    // so this is not a tidiness assertion.
    expect(PLURAL, 'the swept marker is not the parenthesised plural').toBe('round(s)');
  });

  /**
   * ⭐ THE ONE TYPED COPY in this file, deliberately, and it is here rather than buried in an
   * assertion about something else.
   *
   * Detecting «the source moved» needs a reference outside the source, and any such reference is
   * either typed or another copy — one typed copy is the floor, not a smell. Wiring every reader
   * to `REVIEW_FORMAT` was tried and measured VACUOUS for exactly this: a reader that reads the
   * constant cannot notice the constant changing.
   *
   * ⚠ It lives in a test NAMED for it because of a diagnosis problem, and the honest version of
   * that claim is narrower than the first one written here. A drifted constant does NOT red one
   * test; it reds three, because the format legitimately appears in three different facts — this
   * pin, «the template teaches the same format», and the aggregate placeholder message. What
   * changed is that exactly one of them is NAMED for a format change, so the cause is readable
   * instead of inferred from near-identical `Object.is` output. Measured: four before, three
   * after, one self-announcing. The one that left the set is the free-text assertion, which now
   * reads the constant — and it did not go vacuous doing so, which was the risk: it still has its
   * own witness for its own purpose, that the message prescribes the format at all.
   */
  it('⭐ REVIEW_FORMAT is this exact string — changing it is a deliberate act', () => {
    expect(REVIEW_FORMAT).toBe('<n> <model> <round|rounds>, <result>');
  });

  it('⭐ the format in the script and the one in the template are one string, not two', () => {
    // Four copies of this format once agreed with each other and three were wrong. The script's
    // two messages now interpolate `REVIEW_FORMAT`; this holds the template to the same value, so
    // there is no pair left that can drift.
    const shipped = (extractRecord(TEMPLATE) as { fields: Record<string, string> }).fields;
    expect(shipped['review'], 'the template teaches a different format than the script prescribes').toBe(REVIEW_FORMAT);
  });

  it('⭐ …and so is the template\'s PROSE copy, which was the fourth and had no witness', () => {
    // ⚠ The assertion above reads `extractRecord(…).fields` — the SKELETON inside the fence, and
    // nothing else. The field DESCRIPTION above that fence quotes the same format in prose, and
    // it was one of the four copies this change set out to unify. It was also the only one left
    // that no test read: the sweep below greps the single literal `round(s)`, which the template
    // no longer contains anywhere, so reverting the description to any other wrong spelling —
    // `<round|round>`, `rounds(s)`, or deleting the quotation entirely — left all tests green.
    // Found by a delta round on the fix, not by the fix.
    //
    // Keyed on the text OUTSIDE the fence, or this would pass on the skeleton the test above
    // already covers and witness nothing new.
    const FENCE = '```gate-record';
    // ⚠ Exactly ONE fence, asserted rather than assumed. With two, `indexOf` finds the first and
    // `indexOf('```', …)` its close, so the second survives the cut and the assertion below can
    // be satisfied by a skeleton again.
    //
    // ⚠ What it covers, stated narrowly because an earlier version of this comment claimed it
    // "closes the class": it counts this ONE spelling. A `~~~gate-record` fence is invisible to
    // it — and to `extractRecord`, which anchors on ```` ```gate-record ```` at line start, so the
    // two agree on that. Where they DIVERGE: this count is the broader of the two, because it
    // counts the marker anywhere, including inside prose. An inline mention would redden this
    // test while the parser sees one fence. That direction is the safe one — a false red, not a
    // false green — and it is the reason this is a count and not a parse.
    expect(TEMPLATE.split(FENCE).length - 1, 'the template no longer has exactly one gate-record fence').toBe(1);
    const fence = TEMPLATE.indexOf(FENCE);
    const fenceEnd = TEMPLATE.indexOf('```', fence + 3);
    expect(fenceEnd, 'the gate-record fence is never closed').toBeGreaterThan(fence);
    const prose = TEMPLATE.slice(0, fence) + TEMPLATE.slice(fenceEnd + 3);

    expect(prose, 'the field description no longer quotes the format the script prescribes').toContain(REVIEW_FORMAT);

    // ⚠ The control for the slicing, and its OWN control above it — which is the part worth
    // keeping. The first version of this asserted that `prose` does not contain
    // `head: <40-hex sha of this PR's head commit>`. That string is not in the template and never
    // was; the skeleton reads `head: <short SHA>`. I wrote the marker from memory, so the control
    // was green against any slicing whatsoever, including none. A `not.toContain` whose needle
    // does not exist is not a weak control, it is NO control — and it looks exactly like a
    // passing one. So the needle is proven present in the whole file before its absence in the
    // slice means anything.
    const SKELETON_LINE = `review: ${REVIEW_FORMAT}`;
    expect(TEMPLATE, 'the control marker is not in the template at all — this assertion proves nothing').toContain(SKELETON_LINE);
    expect(prose, 'the fence was not cut out, so the assertion above may be reading the skeleton').not.toContain(SKELETON_LINE);
  });

  it('is rejected on `security:` too, which needs a diff that OWES that gate', () => {
    // ⚠ The test above runs against `CODE`, which does not owe `security` — so the template's
    // `security:` placeholder is not read there at all. Without this case the field could be added
    // to the template, be nonsense, and nothing would notice until a security diff hit it. Same
    // reasoning as the assertion above, one gate further.
    const errors = evaluate({ body: TEMPLATE, head: HEAD, files: SEC }).errors.join(' ');
    expect(errors).toContain('`security: <origin> (<model>), <result>`');
  });

  /**
   * ⭐ THE OTHER HALF OF THE SAME PROPERTY, and its absence cost a real PR a red check on a
   * record whose author had filled the template in correctly.
   *
   * Everything above pins that the skeleton is REJECTED as shipped — deliberately, so that no
   * attestation is answered in advance by the file asking the question. That says nothing about
   * what happens when an author DOES fill it in, and the two can disagree: `review:` shipped as
   * `<n> <model> round(s), <result>`, where `(s)` is notation sitting OUTSIDE the angle brackets.
   * Replace every bracketed slot correctly and the literal `round(s)` stays, which the grammar
   * refuses (`rounds?` — `round` or `rounds`). Three places carried that string: the skeleton, the
   * message prescribing the format, and the assertion above pinning the message. Agreeing with each
   * other is not the same as being right.
   *
   * ⚠ The regex built FROM the skeleton is what makes this test mean something. Substituting a
   * whole line would pass whatever the skeleton said — it would never read the literals. Freeing
   * only the bracketed parts makes the fill prove it kept every other character, so a skeleton
   * literal that is not valid input cannot satisfy both this and the grammar.
   *
   * ⚠ WHAT IT GIVES UP, since the fix moved the plural inside a slot: `review:` now has no word
   * literal left, so its shape is pure structure (`^(.+?) (.+?) (.+?), (.+?)$`) and a future
   * skeleton that DROPPED the comma would still match this fill while being unfillable. Measured.
   * The alternative — a bare `round` literal — keeps that one anchor but makes the test's own
   * doctrine false for a legitimate `3 opus rounds`, so the anchor is the cheaper thing to lose.
   * ⚠ And it buys less than it looks: of three drifts measured as missed — comma dropped, a
   * trailing extra slot, slots reordered — only the first is recovered by keeping a literal. The
   * other two are a property of `(.+?)` absorbing whatever sits between slots and are missed by
   * BOTH options, so they are not a reason to re-litigate the choice. The structure still kills
   * the drifts that change a separator (`;` for the comma, or an inserted ` on <date>`).
   * For four of the seven fields the shape is `^(.+?)$` and checks nothing; it does real work on
   * `review`, `security` and `mutations`. The loop stays uniform so a NEW field is covered
   * without anyone remembering to add it.
   */
  it('⭐ is ACCEPTED once its bracketed slots are filled, keeping what sits outside them', () => {
    // One value per field, in the form an author would write. Keyed BY FIELD on purpose: a field
    // added to the template without a value here fails below by name, which is the drift this
    // exists to catch — in the direction the rejection tests structurally cannot see.
    const FILLED: Record<string, string> = {
      head: HEAD.slice(0, 8),
      gates: 'code-review, delta, security',
      review: '1 opus round, no findings',
      security: 'own round (opus), no findings',
      delta: `clean on e91555e4..${HEAD.slice(0, 8)}`,
      mutations: '12 killed, 0 survived',
      closes: 'none',
      ux: 'reviewed U-001',
    };
    const parsed = extractRecord(TEMPLATE) as { fields: Record<string, string> } | null;
    expect(parsed, 'the template no longer carries a gate-record block at all').not.toBeNull();
    const shipped = parsed!.fields;
    const fields = Object.keys(shipped);
    expect(fields.length, 'an empty block would make every assertion below vacuous').toBeGreaterThan(3);

    for (const f of fields) {
      const line = shipped[f]!;
      // Still a question rather than an answer — checked here for EVERY field, where the
      // rejection test above names four.
      expect(line, `template field \`${f}:\` ships an answer, not a placeholder`).toContain('<');
      expect(FILLED[f], `no fill value for template field \`${f}:\` — add one to FILLED`).toBeDefined();
      // Escape first, THEN free the slots: `mutations:`'s ` killed, ` survives as literal text
      // while `<n>` becomes a group. Reversing the order would free nothing — the inserted
      // `(.+?)` would itself be escaped. (The defect that prompted all this was a parenthesised
      // plural, whose parentheses this escape is what keeps literal; the example is deliberately
      // a literal that still exists in the skeleton rather than the removed one.)
      const shape = new RegExp(
        `^${line.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/<[^>]*>/g, '(.+?)')}$`,
      );
      expect(
        FILLED[f]!,
        `the fill for \`${f}:\` does not keep the skeleton's literal text — skeleton says \`${line}\``,
      ).toMatch(shape);
    }

    // ⚠ ONE diff, and it is the one that owes `security` — because that field is only READ
    // when the gate is due, so a code-only run leaves the template's security line unexercised.
    // An earlier version evaluated both. The code leg was measured redundant: the gates a code
    // diff owes are a subset of a security diff's, every ungated check runs identically, and
    // listing a gate that is not owed is not an error — so its errors are always a subset.
    // A case that cannot change the answer is one this file removes on sight.
    // ⚠ `evaluate` returns `{ok, notes}` on success and carries `errors` only on failure —
    // measured, not assumed. So the assertion reads `ok` and quotes the errors when it fails,
    // because «expected false to be true» would not say WHICH field refused.
    const body = `## Summary\n\nSomething.\n\n\`\`\`gate-record\n${fields
      .map((f) => `${f}: ${FILLED[f]}`)
      .join('\n')}\n\`\`\`\n`;
    // The range is read from git in `main`; here a check that accepts it stands in for one.
    const v = evaluate({ body, head: HEAD, files: SEC, delta: { predates: false, check: () => [] } });
    expect(v.ok, `the filled template was refused: ${(v.errors ?? []).join(' ')}`).toBe(true);
  });
});

describe('gate-record — the block is found where it is written', () => {
  it('reads fields regardless of surrounding prose', () => {
    const parsed = extractRecord(record());
    expect(parsed.fields).toMatchObject({ delta: 'clean', gates: 'code-review, delta' });
  });

  it('returns null rather than throwing on an empty body', () => {
    expect(extractRecord('')).toBeNull();
  });
});

describe('gate-record — `closes:`, required with `none` allowed', () => {
  it('⭐ refuses a record that omits it, so absence cannot mean two things', () => {
    // The whole design in one test. An OPTIONAL field is missing both when a PR
    // closes nothing and when its author was in a hurry — and a query over a
    // field like that cannot tell those apart, which is exactly why the detector
    // built on `git log --grep` measured recall 0/2.
    const v = evaluate({ body: record({ closes: '' }), head: HEAD, files: CODE });
    expect(v.ok).toBe(false);
    expect(v.errors?.join(' ')).toContain('`closes:` is missing');
  });

  it('accepts `none` — declining is an answer, not a silence', () => {
    expect(evaluate({ body: record({ closes: 'none' }), head: HEAD, files: CODE }).ok).toBe(true);
  });

  it('accepts one id and a list, in either separator this register uses', () => {
    // Invented ids; none names a real row.
    for (const value of ['DEF-' + 'example-single-id',
                         'DEF-a-row, DEF-b-row', // public-repo-guard:allow: fabricated ids, parser INPUT not a reference
                         'DEF-a-row · DEF-b-row']) { // public-repo-guard:allow: fabricated ids, parser INPUT not a reference
      // `visibility: 'private'`: the id shape is the subject, and only a private run accepts an id.
      const v = evaluate({ body: record({ closes: value }), head: HEAD, files: CODE, visibility: 'private' });
      expect(v.ok, `rejected ${value}`).toBe(true);
    }
  });

  it('refuses something that is not a register id, and says so about `closes`', () => {
    // Including the near-misses a person actually types: a PR number, prose that
    // reads like an answer, and the template's own placeholder — `head:` has a
    // dedicated placeholder test and this field had none.
    // The wrong-case values are assembled, so this file adds no id-shaped literal.
    for (const value of ['#1262', 'nothing', 'DEF_underscore', ['def', 'lowercase-prefix'].join('-'),
                         '<DEF-… ids this PR settles, or none>']) {
      const v = evaluate({ body: record({ closes: value }), head: HEAD, files: CODE });
      expect(v.ok, `accepted ${value}`).toBe(false);
      // Asserting only `ok:false` lets a mutant that reds for an unrelated reason
      // survive — the reader would be sent to the wrong field.
      expect(v.errors?.join(' '), `wrong error for ${value}`).toContain('closes');
    }
  });

  it('tells an EMPTY field apart from a missing one', () => {
    // Two different mistakes and two different instructions: one forgot the line,
    // the other left it blank. The helper drops empty values, so a blank line has
    // to be built by hand — which is why this branch went untested.
    const blank = record().replace('closes: none', 'closes:');
    const v = evaluate({ body: blank, head: HEAD, files: CODE });
    expect(v.ok).toBe(false);
    expect(v.errors?.join(' ')).toContain('`closes:` is empty');
    expect(v.errors?.join(' ')).not.toContain('is missing');
  });

  it('accepts `none` whatever its case, as `head:` accepts a SHA in any case', () => {
    // `None` is what a person types. A false red on a legitimate PR is how a
    // guard earns a bypass — this file says so about `head:` and it is the same
    // argument here.
    for (const value of ['none', 'None', 'NONE']) {
      expect(evaluate({ body: record({ closes: value }), head: HEAD, files: CODE }).ok, value).toBe(true);
    }
  });

  it('⭐ does not demand it where no record is demanded at all', () => {
    // The two standing exemptions must keep working, or every dependabot PR goes
    // permanently red and this field's first effect is to break auto-merge.
    //
    // The record is PRESENT and its `closes:` absent — that combination is the
    // point. An earlier version passed `body: ''`, which has no record at all,
    // so the exemption returned before reaching any new code: it passed on the
    // implementation from BEFORE this change and proved nothing about it.
    const noCloses = record({ closes: '' });
    expect(evaluate({ body: noCloses, head: HEAD, files: ['docs/getting-started.md'] }).ok).toBe(true);
    expect(evaluate({ body: noCloses, head: HEAD, files: CODE, author: 'dependabot[bot]' }).ok).toBe(true);
    // The control: the same body on a non-exempt, human, code diff IS refused —
    // without it the two lines above would also pass if the check never ran.
    expect(evaluate({ body: noCloses, head: HEAD, files: CODE }).ok).toBe(false);
  });

  it('⭐ reports the missing field ALONGSIDE other problems, not instead of them', () => {
    // A check that returns on the first error teaches people to fix one thing
    // per CI round. The record here is wrong in two independent ways and both
    // must be named in one run.
    const v = evaluate({ body: record({ closes: '', gates: 'code-review' }), head: HEAD, files: CODE });
    const joined = v.errors?.join(' ') ?? '';
    expect(joined).toContain('`closes:` is missing');
    expect(joined).toContain('requires the `delta` gate');
  });
});

describe('gate-record — a line nothing reads is a line that lost something', () => {
  it('⭐ refuses an id continued on the next line instead of dropping it', () => {
    // The failure this whole PR exists to prevent, reproduced INSIDE the fix: a
    // second id on a continuation line parsed as nothing, and the guard against
    // a datum going missing let a datum go missing. Green tick, id gone.
    const body = record().replace('closes: none', 'closes: DEF-a-row,\n  DEF-b-row'); // public-repo-guard:allow: fabricated ids, parser INPUT not a reference
    const v = evaluate({ body, head: HEAD, files: CODE });
    expect(v.ok).toBe(false);
    expect(v.errors?.join(' ')).toContain('nothing reads it');
  });

  it('⭐ refuses a repeated field rather than letting the last one win', () => {
    // A leftover `closes: none` under a real answer silently overwrote it. Same
    // reasoning this file already applies to two BLOCKS, one level down.
    const body = record().replace('closes: none', 'closes: DEF-a-row\ncloses: none'); // public-repo-guard:allow: fabricated ids, parser INPUT not a reference
    const v = evaluate({ body, head: HEAD, files: CODE });
    expect(v.ok).toBe(false);
    expect(v.errors?.join(' ')).toContain('repeats');
  });

  it('still accepts blank lines inside the block', () => {
    // The control. Rejecting every unparsed line must not reject the ones people
    // use to group fields — that would be a false red on a correct record.
    const body = record().replace('delta: clean', '\ndelta: clean\n');
    expect(evaluate({ body, head: HEAD, files: CODE }).ok).toBe(true);
  });
});

describe('gate-record — a real register id may carry a capital', () => {
  it('⭐ accepts a closes: id containing a capital letter', () => {
    // The lower-case-only shape refused such an id, so a row named that way
    // could never appear in `closes:` — a guard that cannot express a correct
    // answer. Core cannot check existence (the register is in the private repo),
    // which makes getting the SHAPE right the only thing standing between a typo
    // and a green tick here.
    expect(evaluate({ body: record({ closes: 'DEF-' + 'example-camelCase-id' }), head: HEAD, files: CODE, visibility: 'private' }).ok)
      .toBe(true);
  });

  it('still refuses what is not an id at all', () => {
    // The control: widening for capitals must not widen into accepting anything.
    for (const value of ['#1262', 'DEF_underscore', ['Def', 'wrong-prefix'].join('-'), 'nothing']) {
      expect(evaluate({ body: record({ closes: value }), head: HEAD, files: CODE }).ok, value).toBe(false);
    }
  });
});

describe('gate-record — a public body names no register row', () => {
  // Assembled, so this file carries no id-shaped literal.
  const ID = ['DEF', 'example-row'].join('-');

  it('takes only `none` in `closes:`, and does not print what was written there', () => {
    const v = evaluate({ body: record({ closes: ID }), head: HEAD, files: CODE });
    expect(v.ok).toBe(false);
    expect(v.errors?.join(' ')).toContain('takes only `none`');
    // The CI log of a public repo is public: the refusal must not repeat the id.
    expect(v.errors?.join(' ')).not.toContain(ID);
    // Control: a private run still accepts it, so the refusal above is the visibility.
    expect(evaluate({ body: record({ closes: ID }), head: HEAD, files: CODE, visibility: 'private' }).ok).toBe(true);
  });

  it('does not print a malformed value either', () => {
    // A value that is not an id shape gets the same public refusal, not the id-shape message,
    // which would repeat it.
    const value = ['DEF', 'example_row'].join('_');
    const v = evaluate({ body: record({ closes: value }), head: HEAD, files: CODE });
    expect(v.ok).toBe(false);
    expect(v.errors?.join(' ')).toContain('takes only `none`');
    expect(v.errors?.join(' ')).not.toContain(value);
  });

  it('asks for `none` when the field is missing, not for rows', () => {
    const v = evaluate({ body: record().replace('closes: none\n', ''), head: HEAD, files: CODE });
    expect(v.ok).toBe(false);
    expect(v.errors?.join(' ')).toContain('write `closes: none`');
    expect(v.errors?.join(' ')).not.toContain('name the register rows');
  });

  it('finds an id anywhere in the body, by line, and nothing that only looks like one', () => {
    expect(registerIdLines(`a\nsee ${ID} here\nb`)).toEqual([2]);
    expect(registerIdLines(`\`\`\`\n${ID}\n\`\`\``)).toEqual([2]);
    expect(registerIdLines(`(${ID})`)).toEqual([1]);
    // Case-insensitive: a pasted row file name or a typed id can arrive in lower case.
    expect(registerIdLines(['def', 'lower-row'].join('-'))).toEqual([1]);
    // Built at runtime: a literal of that shape trips this repo's own push guard.
    for (const clean of [['UN', 'DEF', '-x'].join(''), 'undefined-x', 'DEF-', 'DEF -x', 'DEFAULT', 'no id here']) {
      expect(registerIdLines(clean), clean).toEqual([]);
    }
  });

  it('refuses a public body whose prose names a row, with the line and without the id', () => {
    const body = `${record()}\n\nThis closes ${ID} in the register.`;
    const v = evaluate({ body, head: HEAD, files: CODE });
    expect(v.ok).toBe(false);
    const e = v.errors?.join(' ') ?? '';
    expect(e).toContain('names a register row (line');
    expect(e).not.toContain(ID);
    // Control: the same record without the sentence passes.
    expect(evaluate({ body: record(), head: HEAD, files: CODE }).ok).toBe(true);
  });

  it('reads the body of a docs PR too, where no record is demanded', () => {
    const v = evaluate({ body: `Docs only. Settles ${ID}.`, head: HEAD, files: ['docs/getting-started.md'] });
    expect(v.ok).toBe(false);
    expect(v.errors?.join(' ')).toContain('names a register row');
  });

  it('ships a template that passes its own rule', () => {
    const template = readFileSync(fileURLToPath(new URL('../.github/pull_request_template.md', import.meta.url)), 'utf8');
    expect(registerIdLines(template)).toEqual([]);
  });

  it('refuses a title that names a row, and says it is the title', () => {
    const v = evaluate({ body: record(), title: `Fix the thing (${ID})`, head: HEAD, files: CODE });
    expect(v.ok).toBe(false);
    expect(v.errors?.join(' ')).toContain('the TITLE names a register row');
    expect(v.errors?.join(' ')).not.toContain(ID);
    // Control: the same title without the id passes.
    expect(evaluate({ body: record(), title: 'Fix the thing', head: HEAD, files: CODE }).ok).toBe(true);
  });

  it('masks an id that another check would quote back', () => {
    // `review:` and `gates:` refusals quote the field; the id in it must not reach the log.
    for (const over of [{ review: `1 opus round, 2 findings, 1 fixed, 1 filed as ${ID}` }, { gates: `code-review, delta, ${ID}` }]) {
      const v = evaluate({ body: record(over), head: HEAD, files: CODE });
      expect(v.ok).toBe(false);
      expect(v.errors?.join(' '), JSON.stringify(over)).not.toContain(ID);
    }
    expect(withoutRegisterIds(`a ${ID} b`)).toBe('a DEF-… b');
    // Lower case is an id too, and the mask must take all of it, not just the first.
    expect(withoutRegisterIds(`${ID.toLowerCase()} and ${ID}`)).toBe('DEF-… and DEF-…');
  });

  it('reads body and title from the event payload file, not from the environment', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gr-event-'));
    try {
      const p = join(dir, 'event.json');
      writeFileSync(p, JSON.stringify({ pull_request: { title: 'T', body: 'B' } }));
      expect(readEventPr(p)).toEqual({ body: 'B', title: 'T' });
      writeFileSync(p, JSON.stringify({ pull_request: { title: 'T', body: null } }));
      expect(readEventPr(p)).toEqual({ body: '', title: 'T' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the CLI reads body and title from --event-file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gr-cli-'));
    const script = fileURLToPath(new URL('../scripts/gate-record.mjs', import.meta.url));
    const run = (pr: { title: string; body: string }) => {
      const ev = join(dir, 'event.json');
      const files = join(dir, 'files.txt');
      writeFileSync(ev, JSON.stringify({ pull_request: pr }));
      writeFileSync(files, CODE.join('\n'));
      const env = { ...process.env };
      delete env.REPO_PRIVATE;
      delete env.GITHUB_REPOSITORY;
      // The head is a commit of the checkout the script runs in: a head it lacks is refused (exit 2).
      return spawnSync(process.execPath, [script, '--event-file', ev, '--head', old.sha, '--base', old.sha, '--files-file', files, '--repo-visibility', 'public'], { cwd: old.dir, encoding: 'utf8', env });
    };
    const old = oldBase();
    try {
      // The `ux:` line keeps this test about titles, whatever the base owes.
      const cliRec = record({ ux: 'reviewed U-001', head: old.sha.slice(0, 8) });
      const ok = run({ title: 'Fix the thing', body: cliRec });
      expect(ok.status, ok.stdout + ok.stderr).toBe(0);
      const badTitle = run({ title: `Fix ${ID}`, body: cliRec });
      expect(badTitle.status).toBe(1);
      expect(badTitle.stdout).toContain('the TITLE names a register row');
      expect(badTitle.stdout).not.toContain(ID);
      const badBody = run({ title: 'Fix the thing', body: `${cliRec}\nSee ${ID}.\n` });
      expect(badBody.status).toBe(1);
      expect(badBody.stdout).toContain('the body names a register row');
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(old.dir, { recursive: true, force: true });
    }
  });

  it('leaves a private body and a bot body alone', () => {
    const body = `${record()}\n\nThis closes ${ID}.`;
    expect(evaluate({ body, head: HEAD, files: CODE, visibility: 'private' }).ok).toBe(true);
    expect(evaluate({ body, head: HEAD, files: CODE, author: 'dependabot[bot]' }).ok).toBe(true);
  });
});

describe('gate-record — a docs diff owes no gates, which is not the same as owing no record', () => {
  const DOCS = ['docs/getting-started.md'];

  // The check used to `return { ok: true }` the moment it saw a docs-only diff —
  // before `extractRecord` ran. So on those PRs it printed a tick without reading a
  // single field, and the output could not tell "checked and clean" from "never
  // looked". Both look the same from outside, which is the whole cost: on
  // 2026-09-02 a session judged three docs-only PRs by their `gate-record` block
  // and, on one of them, re-pinned `head:` after an `update-branch` and read the
  // green check as confirmation. It had never been read.
  it('THE POINT: a stale head pin on a docs PR is refused, where it used to pass unread', () => {
    const stale = record({ head: '9999999999999999999999999999999999999999' });
    const v = evaluate({ body: stale, head: HEAD, files: DOCS });
    expect(v.ok).toBe(false);
    expect(v.errors?.join(' ')).toContain('record pins head');
  });

  // pro#685, live at the time of writing: `gates:` written as a bullet list, so the
  // two gate attestations under it are read by nothing at all.
  it('a line that is not `field: value` is refused on a docs PR too', () => {
    const body = [
      '## Summary', '', 'Docs.', '', '```gate-record',
      `head: ${HEAD.slice(0, 8)}`,
      'gates:',
      '  - code-review: not-run (docs-only diff)',
      '```', '',
    ].join('\n');
    const v = evaluate({ body, head: HEAD, files: DOCS });
    expect(v.ok).toBe(false);
    expect(v.errors?.join(' ')).toContain('is not `field: value`');
  });

  it('an unknown gate name is refused on a docs PR too', () => {
    const v = evaluate({ body: record({ gates: 'code-review, vibes' }), head: HEAD, files: DOCS });
    expect(v.ok).toBe(false);
    expect(v.errors?.join(' ')).toContain('unknown gate');
  });

  // The delayed ignition, as one assertion: the SAME body, silently passing on a
  // docs diff and refused the day a source file joins the branch. That gap is what
  // made the defect expensive — a record can be "passing" for weeks and then fail
  // all at once, on a PR nobody touched.
  it('⭐ the same broken record no longer passes on docs and fails on code', () => {
    const stale = record({ head: '9999999999999999999999999999999999999999' });
    expect(evaluate({ body: stale, head: HEAD, files: DOCS }).ok).toBe(false);
    expect(evaluate({ body: stale, head: HEAD, files: CODE }).ok).toBe(false);
  });

  // What a docs diff genuinely does not owe. Each of these would be an error on a
  // code diff, and demanding them here would buy a fabricated line.
  it('no gate is demanded, and neither is a delta round', () => {
    const v = evaluate({ body: record({ gates: '', delta: '', mutations: '' }), head: HEAD, files: DOCS });
    expect(v.ok).toBe(true);
    // The control: the same record on a code diff IS refused, or the line above
    // would also pass if the docs branch skipped every check as it used to.
    expect(evaluate({ body: record({ gates: '', delta: '', mutations: '' }), head: HEAD, files: CODE }).ok).toBe(false);
  });

  it('a docs PR with no record at all still passes', () => {
    // 4 of the 5 open docs-only PRs across both repos carry no block. Demanding one
    // would turn a fix for a silent check into a wave of red on work that never
    // claimed anything.
    const v = evaluate({ body: '## Summary\n\nJust docs.\n', head: HEAD, files: DOCS });
    expect(v.ok).toBe(true);
    expect(v.notes?.join(' ')).toContain('no gate record required');
  });

  // The finding was that the OUTPUT could not distinguish the two states. A fix that
  // leaves them printing the same thing has not closed it.
  it('⭐ says which of the two happened, so a reader can tell them apart', () => {
    const read = evaluate({ body: record(), head: HEAD, files: DOCS });
    expect(read.ok).toBe(true);
    expect(read.notes?.join(' ')).toContain('the record is still read');
    const unread = evaluate({ body: '## Summary\n\nJust docs.\n', head: HEAD, files: DOCS });
    expect(unread.notes?.join(' ')).not.toContain('the record is still read');
  });

  it('the bot exemption still returns before any of this', () => {
    const stale = record({ head: '9999999999999999999999999999999999999999' });
    expect(evaluate({ body: stale, head: HEAD, files: CODE, author: 'dependabot[bot]' }).ok).toBe(true);
  });
});

// An independent mutation round against the block above found 9 survivors in 19
// mutations — while the author's own 6 all died. Not one survivor was a defect:
// every behaviour below was already correct and measured to be correct. What was
// missing was the assertion, which is the same thing as the guard being deletable.
//
// Kept in one place because they share a cause: each pins a boundary that the
// existing tests approached from one side only.
describe('gate-record — boundaries a foreign mutation set walked straight through', () => {
  const DOCS = ['docs/getting-started.md'];

  // The docs block asserts head, gates and parse shape — and never touches
  // `closes:`. So the one field this change deliberately does NOT demand there was
  // also the one whose SHAPE went unchecked, which is the delayed ignition again:
  // green for weeks, red the day a source file lands.
  it('a malformed `closes:` is refused on a docs PR too — not demanded is not unread', () => {
    const v = evaluate({ body: record({ closes: '#1262' }), head: HEAD, files: DOCS, visibility: 'private' });
    expect(v.ok).toBe(false);
    expect(v.errors?.join(' ')).toContain('is not a register id');
    const pub = evaluate({ body: record({ closes: '#1262' }), head: HEAD, files: DOCS });
    expect(pub.ok).toBe(false);
    expect(pub.errors?.join(' ')).toContain('takes only `none`');
  });

  // `startsWith`, not `includes`. A pin taken from the MIDDLE of the SHA would
  // otherwise satisfy "pins this commit", and the field's whole job is to name one
  // commit rather than to appear somewhere in it.
  it('a non-prefix substring of the head is not a pin', () => {
    const middle = HEAD.slice(3, 11);
    expect(HEAD).toContain(middle);          // control: it really is a substring
    expect(HEAD.startsWith(middle)).toBe(false);
    expect(evaluate({ body: record({ head: middle }), head: HEAD, files: CODE }).ok).toBe(false);
  });

  // The floor is 7. The existing test uses a 4-character pin, so every floor from 5
  // to 7 passed it — the boundary was pinned from one side only.
  it('the pin floor is 7, checked from just below it', () => {
    expect(evaluate({ body: record({ head: HEAD.slice(0, 6) }), head: HEAD, files: CODE }).ok).toBe(false);
    expect(evaluate({ body: record({ head: HEAD.slice(0, 7) }), head: HEAD, files: CODE }).ok).toBe(true);
  });

  // The junk-line check exists so a line nothing reads cannot sit in the block
  // pretending to. Its tests used bullets and continuation lines; a capitalised key
  // is the form that LOOKS like a field, which is the one that would actually be
  // written by someone.
  it('`Note: prose` is junk too — a capital does not make it a field', () => {
    const body = [
      '## Summary', '', 'x', '', '```gate-record',
      `head: ${HEAD.slice(0, 8)}`, 'gates: code-review, delta', 'delta: clean',
      'mutations: 12 killed, 0 survived', 'closes: none',
      'Note: prose that nothing reads',
      '```', '',
    ].join('\n');
    const v = evaluate({ body, head: HEAD, files: CODE });
    expect(v.ok).toBe(false);
    expect(v.errors?.join(' ')).toContain('is not `field: value`');
  });

  // `delta:` is an EQUALITY check. The rejection cases are all words that do not
  // contain "clean", so a substring implementation passed every one of them and
  // died only on the shipped PR template's `<clean?>` placeholder — i.e. the
  // equality was held up by a test about something else, and a reworded template
  // would have dropped it silently.
  it('`delta: not clean` is refused — equality, not a substring match', () => {
    const v = evaluate({ body: record({ delta: 'not clean' }), head: HEAD, files: CODE });
    expect(v.ok).toBe(false);
    expect(v.errors?.join(' ')).toContain('must be `clean`');
  });

  // DOC_ONLY is anchored on both ends. Unanchored, `notes.md.ts` reads as markdown
  // and a whole source file is exempt from every gate — the same class as the
  // "append a line to the README" hole, reached through the pattern instead of
  // through the file mix.
  it('a source file is not documentation because `.md` or `docs/` appears inside its path', () => {
    expect(requiredGates(['src/core/notes.md.ts'])).not.toBe(null);
    expect(requiredGates(['src/server/docs/handler.ts'])).not.toBe(null);
    // Controls, so the assertions above cannot pass by the filter being broken:
    expect(requiredGates(['docs/getting-started.md'])).toBe(null);
    expect(requiredGates(['README.md'])).toBe(null);
  });

  // The bot exemption returns FIRST, ahead of both the `empty` guard and the docs
  // branch. Ordering is the whole content of that claim, and the test named after it
  // ran with a code diff — which exercises neither. Pinned here as it behaves, with
  // the tension stated rather than changed: a bot PR whose file list failed to
  // arrive is exempted, and the `empty` guard exists precisely for that shape.
  it('the bot exemption really is first — including ahead of the `empty` guard', () => {
    const bot = { body: record(), head: HEAD, author: 'dependabot[bot]' };
    const onEmpty = evaluate({ ...bot, files: [] });
    expect(onEmpty.ok).toBe(true);
    expect(onEmpty.notes?.join(' ')).toContain('is a bot');
    const onDocs = evaluate({ ...bot, files: DOCS });
    expect(onDocs.notes?.join(' ')).toContain('is a bot');
    // The control: without the bot author, the empty list is refused.
    expect(evaluate({ body: record(), head: HEAD, files: [] }).ok).toBe(false);
  });
});

describe('gate-record — the `review:` evidence line', () => {
  // ⛔ Why this block is long: the field exists because a PR listed `code-review` with no round
  // behind it, went green because the LINE was there, and merged — the late review then found five
  // things, four with code effect. And the FORM had to be rebuilt once, so both the accepted and the
  // refused shapes are pinned here, including the arithmetic in both directions.
  it('is required when the diff owes the code-review gate', () => {
    const v = evaluate({ body: record({ review: '' }), head: HEAD, files: CODE });
    expect(v.ok).toBe(false);
    expect(v.errors.join(' ')).toMatch(/needs a `review:` line/);
  });

  it('is NOT required for a docs-only diff, which owes no code gate', () => {
    // No `gates:` at all, which is what a docs-only record looks like — `none` would be read as a
    // gate NAME and rejected as unknown, which is right and cost me one red test.
    const body = `## Summary\n\nDocs.\n\n\`\`\`gate-record\nhead: ${HEAD.slice(0, 8)}\ncloses: none\n\`\`\`\n`;
    expect(evaluate({ body, head: HEAD, files: ['docs/internal/x.md'] }).ok).toBe(true);
  });

  it('accepts `no findings`', () => {
    expect(evaluate({ body: record({ review: '2 sonnet rounds, no findings' }), head: HEAD, files: CODE }).ok).toBe(true);
  });

  it('accepts `all fixed`, which needs no arithmetic', () => {
    expect(evaluate({ body: record({ review: '1 opus round, 5 findings, all fixed' }), head: HEAD, files: CODE }).ok).toBe(true);
  });

  it('accepts `<N> fixed` for all of them — the first line anybody actually wrote', () => {
    // ⛔ The first cut REFUSED this, and it was the shape the first real `review:` line in an open
    // PR used: `2 findings, 2 fixed`. A format whose only way to say "all of them" is a special
    // word rejects the natural sentence, and then the gate looks like pedantry.
    expect(evaluate({ body: record({ review: '1 sonnet round, 2 findings, 2 fixed' }), head: HEAD, files: CODE }).ok).toBe(true);
  });

  it('accepts a breakdown with `refuted`, the slot whose absence forced a lie', () => {
    // ⛔ A finding the author CHECKED AND REJECTED has to be sayable. Without this slot the honest
    // author must write `filed` for a register row that does not exist, or quietly lower N.
    // ⚠ `visibility: 'private'` because the count is INCIDENTAL here: this test is about the
    // `refuted` slot, and in the public repo an open count is refused on its own grounds. Flipping
    // the verdict instead would delete the witness this test exists to be.
    expect(evaluate({ body: record({ review: '1 opus round, 5 findings, 3 fixed, 1 filed, 1 refuted' }), head: HEAD, files: CODE, visibility: 'private' }).ok).toBe(true);
  });

  it('accepts fixed + filed when they sum to N', () => {
    // `visibility: 'private'` — the arithmetic is the subject; see the note above.
    expect(evaluate({ body: record({ review: '1 opus round, 5 findings, 3 fixed, 2 filed' }), head: HEAD, files: CODE, visibility: 'private' }).ok).toBe(true);
  });

  it('REJECTS an UNDER-count — a finding nobody accounted for', () => {
    const e = roundResultErrors('5 findings, 1 fixed, 1 filed', 'review: x').join(' ');
    expect(e).toMatch(/sums to 2, not 5/);
    expect(e).toMatch(/nobody accounted for/);
  });

  it('REJECTS an OVER-count — the same finding counted twice', () => {
    // ⭐ The mutant this exists for: `!== total` weakened to `< total` keeps every other test green,
    // and then `2 findings, 9 fixed, 9 filed` passes. Both directions are errors.
    const e = roundResultErrors('5 findings, 3 fixed, 3 filed', 'review: x').join(' ');
    expect(e).toMatch(/sums to 6, not 5/);
    expect(e).toMatch(/counted twice/);
  });

  it('names the two directions differently, so the message says which mistake it is', () => {
    const under = roundResultErrors('9 findings, 1 fixed', 'review: x').join(' ');
    const over = roundResultErrors('1 findings, 9 fixed', 'review: x').join(' ');
    expect(under).toMatch(/nobody accounted for/);
    expect(over).toMatch(/counted twice/);
  });

  it('rejects `0 findings` and names the one spelling it wants', () => {
    expect(roundResultErrors('0 findings', 'review: x').join(' ')).toMatch(/`no findings` rather than `0 findings`/);
  });

  it('rejects a zero breakdown, which the first cut let through', () => {
    // `all fixed` had an N<1 guard and the breakdown branch did not, so `0 findings, 0 fixed,
    // 0 filed` passed and the "one canonical spelling" was bypassable.
    expect(roundResultErrors('0 findings, 0 fixed, 0 filed', 'review: x')).not.toHaveLength(0);
    expect(roundResultErrors('0 findings, all fixed', 'review: x')).not.toHaveLength(0);
  });

  it('rejects zero rounds — a gate with no round is the omission this field exists for', () => {
    const v = evaluate({ body: record({ review: '0 opus rounds, no findings' }), head: HEAD, files: CODE });
    expect(v.ok).toBe(false);
    expect(v.errors.join(' ')).toMatch(/claims 0 rounds/);
  });

  it('rejects free text, which is exactly what the field replaces', () => {
    // Measured before building this: three attempts to detect "names a result" in PROSE all failed,
    // the third against my own PR body. If a pattern cannot find it, a gate cannot demand it.
    const v = evaluate({ body: record({ review: 'a reviewer looked at it and was happy' }), head: HEAD, files: CODE });
    expect(v.ok).toBe(false);
    // Reads the constant: the tripwire for a changed format now lives in its own named test, so
    // this one is free to assert what it is actually about — that the message prescribes the
    // format at all. (It was typed out for one commit, when the tripwire had no other home.)
    expect(v.errors.join(' ')).toContain(`is not \`${REVIEW_FORMAT}\``);
  });

  it('rejects a model slot that does not START with a letter', () => {
    // ⚠ "At least three characters" was not enough: `1 ... round` and `1 --- rounds` were ACCEPTED,
    // with `...` as the model name, because punctuation satisfies the character class. The letter is
    // what stops a PURE-PUNCTUATION placeholder — and only that one: `a.` and `a-` pass, as the
    // accepting test below says out loud.
    expect(evaluate({ body: record({ review: '1 ... round, no findings' }), head: HEAD, files: CODE }).ok).toBe(false);
    expect(evaluate({ body: record({ review: '1 --- rounds, no findings' }), head: HEAD, files: CODE }).ok).toBe(false);
    expect(evaluate({ body: record({ review: '1 4.6 rounds, no findings' }), head: HEAD, files: CODE }).ok).toBe(false);
  });

  it('rejects a ONE-character model, which the letter rule alone would allow', () => {
    // ⛔ Separate from the test above, because they witness different halves. `1 x round` starts with
    // a letter, so only the length floor refuses it — and with both halves in one test the length
    // mutant survived: `{2,}` → `{1,}` changed nothing for `x`, which is refused either way.
    //
    // ⚠ That mutant is HISTORY, not something you can run here: the floor IS `{1,}` now. The mutant
    // this test kills today is `{1,}` → `{0,}`; the one that raises the floor again is killed by the
    // accepting test below, not by this one.
    expect(evaluate({ body: record({ review: '1 x round, no findings' }), head: HEAD, files: CODE }).ok).toBe(false);
  });

  it('ACCEPTS a two-character model, because `o3` and `r1` are real names', () => {
    // ⚠ The floor is two, not three, and that is measured: three rejected `o3` and `r1`. A gate that
    // refuses a real model name produces a false red, and a false red is how a guard earns a bypass.
    //
    // ⛔ The BOUND this buys, named rather than discovered later: `1 xy round` passes too, and so do
    // `1 a. round` and `1 a- round` — measured, not assumed. So the slot refuses exactly the FORMS it
    // names (one character, pure punctuation, a digit-initial token) — plus, less obviously,
    // anything carrying a character outside `[a-z0-9.+-]`: `gpt_4o`, `deepseek/r1` and `llama3:8b`
    // are all refused, which is why the slot takes a short HANDLE rather than a provider id, and why
    // the error message now says so. A space cannot occur at all, because the format reads the slot
    // as one token. What this is NOT is a check that the model EXISTS. An allowlist would be that check and is the wrong
    // instrument: it would date, and dating is how this slot would start refusing next year's
    // models. What makes the line true is the author; the field exists so the claim is written down,
    // not so CI can verify it. No test of its own for `xy`: mutant `{1,}`→`{2,}` kills it together
    // with the line below, and a second witness for one mutant preserves no more than the first.
    expect(evaluate({ body: record({ review: '1 o3 round, no findings' }), head: HEAD, files: CODE }).ok).toBe(true);
    expect(evaluate({ body: record({ review: '2 r1 rounds, no findings' }), head: HEAD, files: CODE }).ok).toBe(true);
  });

  it('refuses junk BEFORE the count, which the start-anchor is there for', () => {
    // ⛔ The `^` had no witness at all — pre-existing, not introduced here, and found by refuting
    // this diff rather than by reading it. Drop the `^` from the review pattern and every other test
    // in this file stays green, while `garbage 1 opus round, no findings` is ACCEPTED: the record
    // would take free text in front of the claim. A field whose whole job is to be read literally
    // cannot have a loose left edge.
    expect(evaluate({ body: record({ review: 'garbage 1 opus round, no findings' }), head: HEAD, files: CODE }).ok).toBe(false);
    expect(evaluate({ body: record({ review: 'no round at all 2 opus rounds, no findings' }), head: HEAD, files: CODE }).ok).toBe(false);
  });

  // ⛔ THREE end-anchors, THREE tests — deliberately not one. Vitest stops at the first failing
  // assertion, so two anchors asserted in one `it()` means the second is only witnessed when the
  // first already passes: a mutant that removes just the second is then killed by a test that never
  // reached it. Measured — that is how one of these looked covered while it was not.
  //
  // ⭐ And they drive `roundResultErrors` DIRECTLY rather than through `evaluate`, because the
  // grammar now has two callers. A test that reaches it through one of them witnesses that
  // caller's wiring as much as the grammar, and when the second caller lands, the same assertion
  // would say nothing about it. The wiring has its own test below — two claims, two witnesses.
  //
  // ⚠ The precise claim, because the first version of this comment overstated it: every grammar
  // case is witnessed directly — rejections AND acceptances. The `evaluate` tests that also carry
  // grammar shapes stay, because for a POSITIVE case going through the caller is the only way to
  // witness that the caller does not reject what the grammar accepts.
  it('refuses trailing junk after `no findings`', () => {
    expect(roundResultErrors('no findings and 3 left open', 'review: x')).not.toHaveLength(0);
    expect(roundResultErrors('no findings', 'review: x')).toHaveLength(0);
  });

  it('refuses trailing junk after a breakdown count', () => {
    expect(roundResultErrors('2 findings, 2 fixed extra', 'review: x')).not.toHaveLength(0);
    expect(roundResultErrors('2 findings, 2 fixed but also more', 'review: x')).not.toHaveLength(0);
  });

  it('refuses trailing junk after `all fixed`, the third anchor', () => {
    // The one the first pass left unwitnessed: without its `$`, `5 findings, all fixed extra` and
    // `all fixed and 2 left` both pass, and the result trails off into free text again.
    expect(roundResultErrors('5 findings, all fixed extra', 'review: x')).not.toHaveLength(0);
    expect(roundResultErrors('5 findings, all fixed and 2 left', 'review: x')).not.toHaveLength(0);
  });

  it('cites the field the author wrote in EVERY message, not only one', () => {
    // `quoted` exists so a second caller's message names ITS field. A grammar that hard-codes
    // `review:` would mislabel every error the next field produces, and the mislabel is the kind
    // of defect that survives review because the message still reads plausibly.
    //
    // ⚠ THREE messages interpolate it, and the first version of this test witnessed one: deleting
    // `${quoted}` from either of the other two survived all 129 tests. Found by refuting, and the
    // lesson is the general one — a test that says "every message" has to drive every message.
    // ⚠ The inputs avoid the anchors on purpose. `no findings and more` and `2 fixed extra` reach
    // the right messages, but they reach them THROUGH the end-anchors — so this test would also
    // kill the anchor mutants, and each of those would then die in two tests. A kill count that
    // counts a collateral hit overstates the coverage. `something else` and an unknown disposition
    // trigger the same two messages without touching an anchor.
    const cases: Array<[string, RegExp]> = [
      ['something else', /must read/],
      ['2 findings, 1 ignored, 1 fixed', /is not `<n> fixed/],
      ['5 findings, 1 fixed', /does not add up/],
    ];
    for (const [input, shape] of cases) {
      const msgs = roundResultErrors(input, 'security: own round, X');
      expect(msgs.join(' '), input).toMatch(shape);
      expect(msgs[0], input).toContain('security: own round, X');
      expect(msgs[0], input).not.toContain('review:');
    }
  });

  it('REFUSES to run without `quoted`, because the message would read `undefined`', () => {
    // The failure mode of a second caller forgetting the argument is a message that looks right
    // and names no field. So it throws rather than producing one.
    // @ts-expect-error — the runtime guard is the subject; the type already forbids this.
    expect(() => roundResultErrors('no findings', undefined)).toThrow(/needs `quoted`/);
    expect(() => roundResultErrors('no findings', '')).toThrow(/needs `quoted`/);
  });

  it('ACCEPTS the forms it is meant to — directly, not only through a caller', () => {
    // ⚠ Refute-round finding: the REJECTION cases drove the grammar directly, the ACCEPTANCE cases
    // still went through `evaluate`. So the `i`-flag mutants hung on a test that runs through one
    // caller, and would have said nothing about a second one.
    for (const r of ['no findings', 'No Findings', '3 findings, all fixed', '3 findings, All Fixed',
                     '3 findings, 2 fixed, 1 filed', '3 findings, 1 fixed, 1 filed, 1 refuted',
                     '3 findings, 2 Fixed, 1 Filed'])
      expect(roundResultErrors(r, 'review: x'), r).toHaveLength(0);
  });

  it('ACCEPTS the SINGULAR `1 finding`, which no test covered', () => {
    // Mutant `findings?` → `findings` survived all 129 tests: every case used the plural, so the
    // optional `s` was unwitnessed and `1 finding, 1 fixed` would have started being refused.
    expect(roundResultErrors('1 finding, 1 fixed', 'review: x')).toHaveLength(0);
  });

  it('TOLERATES a trailing comma in the breakdown, deliberately', () => {
    // `.filter(Boolean)` is what allows it, and removing it survived all 129 tests. A trailing
    // comma is a typo, not a different claim — refusing it would be a false red, and a false red
    // is how a guard earns a bypass. So the tolerance is ASSERTED rather than left to a filter
    // nobody witnesses; whoever tightens it now has to argue with a test.
    expect(roundResultErrors('2 findings, 2 fixed,', 'review: x')).toHaveLength(0);
  });

  it('REACHES the grammar from the review field — the wiring, not the grammar', () => {
    // ⛔ Its own test, and it is not redundant with the three above: delete the
    // `roundResultErrors(...)` call from the `review:` branch and those three stay green while
    // every malformed result is ACCEPTED. This one dies instead. Measured.
    const r = evaluate({ body: record({ review: '1 opus round, 5 findings, 1 fixed' }), head: HEAD, files: CODE });
    expect(r.ok).toBe(false);
    expect((r.errors ?? []).join('\n')).toContain('sums to 1, not 5');
  });

  it('rejects an unknown disposition', () => {
    expect(roundResultErrors('2 findings, 1 fixed, 1 ignored', 'review: x')).not.toHaveLength(0);
  });

  it('rejects a REPEATED disposition even when the sum happens to work out', () => {
    // ⛔ The discriminator, and the first version of this test did not have it: `3 findings, 2 fixed,
    // 1 fixed` is rejected with OR without the duplicate check, because the later value overwrites
    // the earlier and the sum then fails. So that case proved nothing about the check it named.
    // `2 findings, 2 fixed, 2 fixed` is the case that separates them: overwriting leaves a sum of 2,
    // which MATCHES, so only the duplicate check can refuse it.
    expect(roundResultErrors('2 findings, 2 fixed, 2 fixed', 'review: x').join(' ')).toMatch(/repeats a kind/);
  });

  it('is case-insensitive and tolerates a trailing full stop, like `head:` and `closes:`', () => {
    // A false red here is how a guard earns a bypass — and `head:`/`closes:` are deliberately lax
    // about case for exactly that reason. Being pedantic about `Opus` while accepting `1 x round`
    // would be strict where it does not help and open where it counts.
    // ⚠ The MODEL slot's case is this test's subject; the RESULT's case belongs to the grammar and
    // is witnessed directly above. Asserting both here made the `all fixed` `i`-flag mutant die in
    // two tests, which reads as better coverage than it is.
    expect(evaluate({ body: record({ review: '1 Opus round, no findings' }), head: HEAD, files: CODE }).ok).toBe(true);
    expect(evaluate({ body: record({ review: '1 opus round, 5 findings, all fixed.' }), head: HEAD, files: CODE }).ok).toBe(true);
    // `private`: a `filed` count is refused in a PUBLIC record for its own reason; case is the subject here.
    expect(evaluate({ body: record({ review: '1 opus round, 5 findings, 3 Fixed, 2 Filed' }), head: HEAD, files: CODE, visibility: 'private' }).ok).toBe(true);
  });

  it('accepts a model name with a version or a combination, because our rounds mix them', () => {
    // CLAUDE.md prescribes a regime of a fable round, an opus delta and a fable close — sayable as
    // one combined slot. ⚠ NOT per-round models; that is a limit of this form, named rather than
    // hidden: `3 fable+opus rounds` says which models ran, not which ran when.
    expect(evaluate({ body: record({ review: '1 sonnet-4.6 round, no findings' }), head: HEAD, files: CODE }).ok).toBe(true);
    // Three rounds are past the code-round cap, so the record names its class (capRoundErrors).
    expect(evaluate({ body: record({ review: '3 fable+opus rounds, 7 findings, 5 fixed, 2 filed', 'cap-exempt': 'must' }), head: HEAD, files: CODE, visibility: 'private' }).ok).toBe(true);
  });

  it('accepts a human round, because a person reviewing is not a format error', () => {
    expect(evaluate({ body: record({ review: '1 human round, no findings' }), head: HEAD, files: CODE }).ok).toBe(true);
  });
});

describe('the `security:` evidence line', () => {
  // The gate must actually be due for these to mean anything — a fixture that stopped owing it
  // would make every test below pass by not applying. Checked, not assumed.
  it('owes the gate for this fixture at all', () => {
    const r = requiredGates(SEC);
    expect(r).not.toBeNull();
    expect([...(r as Set<string>)]).toContain('security');
  });

  it('demands the line when the gate is due', () => {
    const v = evaluate({ body: record({ gates: 'code-review, security, delta' }), head: HEAD, files: SEC });
    expect(v.ok).toBe(false);
    expect(v.errors.join(' ')).toMatch(/needs a `security:` line/);
  });

  it('does NOT demand it when the diff does not owe the gate', () => {
    expect(evaluate({ body: record(), head: HEAD, files: CODE }).ok).toBe(true);
  });

  it('accepts `own round` and `leaning on <what>`', () => {
    for (const sec of ['own round (opus), no findings', 'leaning on the v1/v2 parity run (opus), no findings',
                       'own round (opus), 2 findings, 1 fixed, 1 filed', 'Own Round (opus), no findings.'])
      // ⚠ `visibility: 'private'`: one of these counts an OPEN finding, which a PUBLIC record
      // refuses for its own reason. The origin vocabulary is what this test is about.
      expect(evaluate({ body: record({ gates: 'code-review, security, delta', security: sec }), head: HEAD, files: SEC, visibility: 'private' }), sec).toMatchObject({ ok: true });
  });

  it('accepts `origin unclear` as a FULL value, not an escape hatch', () => {
    // ⭐ The third value is what makes the other two honest. A vocabulary of two forces the session
    // that does not KNOW whose round it was to write `own round` — which is the lie this field
    // exists to prevent, and which is how the one recorded instance arose. So this is a plain
    // accept, with no penalty and no second-class message.
    expect(evaluate({ body: record({ gates: 'code-review, security, delta', security: 'origin unclear (opus), no findings' }), head: HEAD, files: SEC }).ok).toBe(true);
    expect(evaluate({ body: record({ gates: 'code-review, security, delta', security: 'origin unclear (opus), 2 findings, 1 fixed, 1 filed' }), head: HEAD, files: SEC, visibility: 'private' }).ok).toBe(true);
  });

  it('names `origin unclear` in the message a missing line produces', () => {
    // If the field demands an origin but never tells the author the honest option exists, the
    // vocabulary is three values wide and two values discoverable.
    const e = evaluate({ body: record({ gates: 'code-review, security, delta' }), head: HEAD, files: SEC }).errors.join(' ');
    expect(e).toMatch(/origin unclear/);
    expect(e).toMatch(/FULL answer/);
  });

  it('rejects an origin outside the three', () => {
    for (const sec of ['nonsense, no findings', 'leaning, no findings', 'own, no findings'])
      expect(evaluate({ body: record({ gates: 'code-review, security, delta', security: sec }), head: HEAD, files: SEC }).ok, sec).toBe(false);
  });

  it('rejects an origin with no result', () => {
    expect(evaluate({ body: record({ gates: 'code-review, security, delta', security: 'own round' }), head: HEAD, files: SEC }).ok).toBe(false);
  });

  it('REACHES the shared result grammar — the wiring, not the grammar', () => {
    // Delete the `roundResultErrors(...)` call from this branch and every other test here stays
    // green while `own round, 2 findings, 1 fixed` passes. One grammar, two callers, two wirings.
    const v = evaluate({ body: record({ gates: 'code-review, security, delta', security: 'own round (opus), 2 findings, 1 fixed' }), head: HEAD, files: SEC });
    expect(v.ok).toBe(false);
    expect(v.errors.join(' ')).toMatch(/sums to 1, not 2/);
  });

  it('points at the REFERENCE when a comma inside it broke the parse', () => {
    // ⚠ `leaning on a, b, no findings` parses as origin `leaning on a` and result `b, no findings`,
    // so the grammar refuses the RESULT — technically true and aimed at the wrong half. The hint
    // sends the reader to the reference instead.
    const e = evaluate({ body: record({ gates: 'code-review, security, delta', security: 'leaning on a, b, no findings' }), head: HEAD, files: SEC }).errors.join(' ');
    expect(e).toMatch(/read as the/);
  });

  it('anchors the origin at the START — a valid origin as a SUFFIX does not count', () => {
    // ⛔ The mutant this exists for: drop the `^` and `x own round, no findings` is ACCEPTED,
    // while every other test here stays green, because none of them put junk in front of a VALID
    // origin. `nonsense` and `own` do not contain one, so they witness the vocabulary and not the
    // anchor. Measured by refuting, not by reading.
    for (const sec of ['x own round (opus), no findings', 'my own round (opus), no findings',
                       'see origin unclear (opus), no findings'])
      expect(evaluate({ body: record({ gates: 'code-review, security, delta', security: sec }), head: HEAD, files: SEC }).ok, sec).toBe(false);
  });

  it('needs a SPACE after `on`, so `leaning onwards` is not an origin', () => {
    // `leaning\s+on\s+` weakened to `\s*` accepts `leaning onwards, no findings`, with `wards` as
    // the reference. Three origins, and each needs its word boundary witnessed — a vocabulary that
    // matches prefixes is not closed.
    for (const sec of ['leaning onwards (opus), no findings', 'own rounds (opus), no findings',
                       'origin unclearly (opus), no findings'])
      expect(evaluate({ body: record({ gates: 'code-review, security, delta', security: sec }), head: HEAD, files: SEC }).ok, sec).toBe(false);
  });

  it('TOLERATES extra whitespace around the words and the comma', () => {
    // The other side of the same patterns: `\s+` rather than a literal space, and `\s*,` rather
    // than `,`. Without these the field would refuse `own  round` and `own round , …`, which are
    // typos and not different claims — and a false red is how a guard earns a bypass. Asserting
    // the tolerance is what keeps a later tightening honest.
    for (const sec of ['own  round (opus), no findings', 'own round (opus) , no findings',
                       'own round (opus),no findings', 'origin   unclear (opus), no findings'])
      expect(evaluate({ body: record({ gates: 'code-review, security, delta', security: sec }), head: HEAD, files: SEC }).ok, sec).toBe(true);
  });

  it('refuses a reference made of nothing, and says THAT rather than the shape', () => {
    // ⛔ Measured as accepted before the fix: `leaning on  , no findings` (two spaces),
    // `leaning on ., …` and `leaning on -, …` all passed the shape. A reference with no letters
    // names nothing a reader can check, so it is the one answer that is neither true nor false —
    // and `origin unclear` is the honest form of that, which the message points at.
    // ⚠ `leaning on , …` with ONE space is in this list on purpose: with `[^,]+?` it failed the
    // SHAPE and got the generic message, while two spaces got the precise one — same defect, two
    // diagnoses, decided by whitespace the author cannot see. The pattern is `*?` for that reason,
    // and this case is what holds it there.
    for (const sec of ['leaning on , no findings', 'leaning on  , no findings',
                       'leaning on ., no findings', 'leaning on -, no findings']) {
      const v = evaluate({ body: record({ gates: 'code-review, security, delta', security: sec }), head: HEAD, files: SEC });
      expect(v.ok, sec).toBe(false);
      expect(v.errors.join(' '), sec).toMatch(/leans on nothing/);
    }
    // And it does not fire on a reference that says something.
    expect(evaluate({ body: record({ gates: 'code-review, security, delta', security: 'leaning on x (opus), no findings' }), head: HEAD, files: SEC }).ok).toBe(true);
  });

  it('adds the comma hint for a CAPITALISED origin too', () => {
    // `/^leaning/i` → `/^leaning/` survives every other test here, because they all write the
    // origin in lower case. The hint would then go missing for `Leaning on …`, which the field
    // accepts — a guard that is case-insensitive in the parse and case-sensitive in the advice.
    const e = evaluate({ body: record({ gates: 'code-review, security, delta', security: 'Leaning on a, b, no findings' }), head: HEAD, files: SEC }).errors.join(' ');
    expect(e).toMatch(/read as the/);
  });

  it('adds NO comma hint when the result is fine, even for a reference origin', () => {
    // The second half of the hint's condition: `resultErrors.length > 0`. Without it the hint
    // would ride along on a perfectly good line — and advice that appears when nothing is wrong
    // is how advice stops being read.
    const v = evaluate({ body: record({ gates: 'code-review, security, delta', security: 'leaning on the parity run (opus), no findings' }), head: HEAD, files: SEC });
    expect(v.ok).toBe(true);
    expect((v.errors ?? []).join(' ')).not.toMatch(/read as the/);
  });

  it('does NOT add the comma hint when the origin was not a reference', () => {
    // The discriminator: a sum error under `own round` has nothing to do with commas, and a hint
    // that fires on every result error would be noise — which is how a message stops being read.
    const e = evaluate({ body: record({ gates: 'code-review, security, delta', security: 'own round (opus), 2 findings, 1 fixed' }), head: HEAD, files: SEC }).errors.join(' ');
    expect(e).toMatch(/sums to 1, not 2/);
    expect(e).not.toMatch(/read as the/);
  });
});

describe('a PUBLIC record does not count open findings', () => {
  // ⛔ Why this exists: the `review:` and `security:` evidence lines were designed in the PRIVATE
  // repo, where `2 findings, 0 fixed, 2 filed` is a useful, checkable sentence. Nobody asked what
  // that sentence means HERE. This repo is public, and the rule is that a security finding which
  // is not yet closed must not be named in public text — not even its existence, which is exactly
  // what a `filed` count states. `gate-record` was the thing REQUIRING it. The grammar was innocent; the SCOPE
  // was the gap.
  const G = 'code-review, security, delta';
  const WITH_COUNT = '1 opus round, 2 findings, 1 fixed, 1 filed';
  const SEC_COUNT = 'own round (opus), 2 findings, 1 fixed, 1 filed';
  const pub = (over: Record<string, string>, files = SEC, visibility = 'public') =>
    evaluate({ body: record(over), head: HEAD, files, visibility });

  it('resolves visibility from the PROPERTY, with the slug as a second source', () => {
    expect(repoVisibility({ privateFlag: 'false', repoSlug: 'lynox-ai/lynox' })).toBe('public');
    expect(repoVisibility({ privateFlag: 'true', repoSlug: 'lynox-ai/lynox-pro' })).toBe('private');
    expect(repoVisibility({ privateFlag: 'false' })).toBe('public');
    expect(repoVisibility({ repoSlug: 'lynox-ai/lynox-pro' })).toBe('private');
  });

  it('answers `unknown` when the two sources CONTRADICT, rather than picking one', () => {
    // The second source exists to contradict, not to decide: if the property says public and the
    // slug says private, something is wrong in a way neither value explains.
    expect(repoVisibility({ privateFlag: 'false', repoSlug: 'lynox-ai/lynox-pro' })).toBe('unknown');
    expect(repoVisibility({ privateFlag: 'true', repoSlug: 'lynox-ai/lynox' })).toBe('unknown');
  });

  it('answers `unknown` with no sources, and lets an explicit value win', () => {
    expect(repoVisibility({})).toBe('unknown');
    expect(repoVisibility({ privateFlag: 'false', repoSlug: 'lynox-ai/lynox', explicit: 'private' })).toBe('private');
  });

  it('counts only `filed`, because that is what stays open', () => {
    expect(openFiledCount('no findings')).toBe(0);
    expect(openFiledCount('5 findings, all fixed')).toBe(0);
    expect(openFiledCount('findings filed privately')).toBe(0);
    expect(openFiledCount('2 findings, 1 fixed, 1 filed')).toBe(1);
    expect(openFiledCount('13 findings, 11 fixed, 1 filed, 1 refuted')).toBe(1);
    // ⛔ Two surviving mutants, both fail-OPEN in the public repo: dropping the `i` flag misses
    // `1 Filed`, which the result grammar accepts as a legal spelling, and `\d+` → `\d` reads a
    // two-digit count as its first digit. Nothing drove either case.
    expect(openFiledCount('3 findings, 2 Fixed, 1 Filed')).toBe(1);
    expect(openFiledCount('20 findings, 8 fixed, 12 filed')).toBe(12);
  });

  it('sums EVERY mention, so an early `0 filed` cannot hide a later count', () => {
    expect(openFiledCount('leaning on the 0 filed sweep (opus), 2 findings, 2 filed')).toBe(2);
  });

  it('counts the other open words: open, left/remaining/still open, deferred, `2x filed`', () => {
    for (const [text, n] of [['2 findings, 2 open', 2], ['2 findings, 2 left open', 2],
                             ['the round that left 3 open', 3], ['1 finding remaining open', 1],
                             ['2 deferred', 2], ['2x filed', 2], ['2 offen', 2]] as const)
      expect(openFiledCount(text), text).toBe(n);
    for (const text of ['no findings', '5 findings, all fixed', '1 opus round, no findings', '11 killed, 0 survived'])
      expect(openFiledCount(text), text).toBe(0);
  });

  it('REFUSES an open count in ANY field of a public record, also one whose grammar did not run', () => {
    // `security:` on a code-only diff, `review:` on a docs diff, and an unknown field.
    const cases: Array<[Record<string, string>, string[]]> = [
      [{ security: 'own round (opus), 2 findings, 2 open' }, CODE],
      [{ security: 'leaning on the round that left 3 open (opus), no findings' }, CODE],
      [{ open: '3' + ' open' }, CODE],
    ];
    for (const [over, files] of cases) {
      const v = evaluate({ body: record(over), head: HEAD, files, visibility: 'public' });
      expect(v.ok, JSON.stringify(over)).toBe(false);
      expect(v.errors.join(' '), JSON.stringify(over)).toMatch(/counts OPEN findings/);
    }
  });

  it('REFUSES a `security:` count in public, and says where the number belongs', () => {
    const v = pub({ gates: G, review: '1 opus round, no findings', security: SEC_COUNT });
    expect(v.ok).toBe(false);
    const e = v.errors.join(' ');
    expect(e).toMatch(/counts OPEN findings/);
    expect(e).toMatch(/private register row/);
  });

  it('ACCEPTS the same `security:` count when the record goes into the private repo', () => {
    // The same check ships in both repos, so `private` has to stay a working answer here.
    const v = evaluate({ body: record({ gates: G, review: '1 opus round, no findings', security: SEC_COUNT }), head: HEAD, files: SEC, visibility: 'private' });
    expect(v.ok, (v.errors ?? []).join(' ')).toBe(true);
  });

  it('REFUSES a `review:` count in public WHEN the record also owes security', () => {
    // The overlap is real wherever security is in play: the same findings get counted in both
    // halves, and the two numbers are then one set rather than two.
    const v = pub({ gates: G, review: WITH_COUNT, security: 'own round (opus), findings filed privately' });
    expect(v.ok).toBe(false);
    expect(v.errors.join(' ')).toMatch(/the `review:` line counts OPEN findings/);
  });

  it('REFUSES a `review:` count in public even with NO security gate, line or path', () => {
    // An earlier cut accepted this ("a review finding is not a security finding"). The rule is that
    // no open gap is named in public text, security or not, and a `2 filed` here is one.
    const v = evaluate({ body: record({ gates: 'code-review, delta', review: WITH_COUNT }), head: HEAD, files: CODE, visibility: 'public' });
    expect(v.ok).toBe(false);
    expect(v.errors.join(' ')).toMatch(/the `review:` line counts OPEN findings/);
    expect(v.errors.join(' ')).toMatch(/security or not/);
  });

  it('ACCEPTS the same record with `findings filed privately`, and the count in the private repo', () => {
    const priv = evaluate({ body: record({ gates: 'code-review, delta', review: '1 opus round, findings filed privately' }), head: HEAD, files: CODE, visibility: 'public' });
    expect(priv.ok, (priv.errors ?? []).join(' ')).toBe(true);
    const inPro = evaluate({ body: record({ gates: 'code-review, delta', review: WITH_COUNT }), head: HEAD, files: CODE, visibility: 'private' });
    expect(inPro.ok, (inPro.errors ?? []).join(' ')).toBe(true);
  });

  it('treats `unknown` as public AND says the property was undeterminable', () => {
    // Fail-closed, with the diagnosis the false red needs: without it the author looks for the
    // mistake in their own body, and a false red without a reason teaches going around the check.
    const v = pub({ gates: G, review: '1 opus round, no findings', security: SEC_COUNT }, SEC, 'unknown');
    expect(v.ok).toBe(false);
    const e = v.errors.join(' ');
    expect(e).toMatch(/COULD NOT BE DETERMINED/);
    expect(e).toMatch(/the mistake is NOT in your body/);
    expect(e).toMatch(/--repo-visibility private/);
  });

  it('reads the FIELD, not the branch — a CLAIMED security gate is checked too', () => {
    // ⛔ The first cut hung this on `required.has('security')`, so a record that merely NAMES the
    // gate, or carries the line on a diff with no security path, was never read: measured GREEN
    // with a `filed` count on a plain code diff. A rule hung on `required` is a rule about the
    // DIFF; this one is about the TEXT.
    for (const over of [
      { gates: G, review: '1 opus round, no findings', security: SEC_COUNT },   // claimed, not owed
      { gates: 'code-review, delta', review: '1 opus round, no findings', security: SEC_COUNT }, // not even named
    ]) {
      const v = evaluate({ body: record(over), head: HEAD, files: CODE, visibility: 'public' });
      expect(v.ok, JSON.stringify(over)).toBe(false);
      expect(v.errors.join(' ')).toMatch(/counts OPEN findings/);
    }
  });

  it('reads the WHOLE field, so the origin free text cannot carry the count', () => {
    // Measured GREEN before: `leaning on the 2 findings 2 filed round, no findings` — the count was
    // read from the result half only, and `leaning on <what>` is free text by design.
    const v = evaluate({
      body: record({ gates: G, review: '1 opus round, no findings', security: 'leaning on the 2 findings 2 filed round (opus), no findings' }),
      head: HEAD, files: SEC, visibility: 'public',
    });
    expect(v.ok).toBe(false);
    expect(v.errors.join(' ')).toMatch(/counts OPEN findings/);
  });

  it('refuses an INVALID explicit visibility rather than falling back to the env', () => {
    // `--repo-visibility pubic` is a typo, and using the environment instead would make the
    // strictness depend on which mistake you made. Fail-closed includes the flag.
    expect(repoVisibility({ explicit: 'pubic', privateFlag: 'true' })).toBe('unknown');
    expect(repoVisibility({ explicit: 'PUBLIC', privateFlag: 'true' })).toBe('unknown');
    expect(repoVisibility({ explicit: 'private', privateFlag: 'false' })).toBe('private');
    expect(repoVisibility({ explicit: 'public', privateFlag: 'true' })).toBe('public');
  });

  it('is robust about the property and the slug, as the resolver claims', () => {
    // ⛔ Four surviving mutants: `.trim()` and both `.toLowerCase()` calls could be deleted with
    // every test green, because nothing drove a padded or upper-case value. The docblock claims
    // robustness; a claim without a witness is a comment.
    expect(repoVisibility({ privateFlag: ' true ' })).toBe('private');
    expect(repoVisibility({ privateFlag: 'TRUE' })).toBe('private');
    expect(repoVisibility({ privateFlag: 'False' })).toBe('public');
    expect(repoVisibility({ repoSlug: 'LYNOX-AI/LYNOX-PRO' })).toBe('private');
    expect(repoVisibility({ repoSlug: ' lynox-ai/lynox ' })).toBe('public');
  });

  it('is fail-closed in the `review:` branch too, not only in `security:`', () => {
    // ⛔ Measured as a surviving mutant: `visibility !== 'private'` weakened to `=== 'public'` in
    // the review branch left every other test here green, because the `unknown` case was only
    // witnessed through `security:`. Fail-closed has to hold in both branches, and a rule proven
    // in one place is proven in one place.
    const v = evaluate({
      body: record({ gates: G, review: WITH_COUNT, security: 'own round (opus), findings filed privately' }),
      head: HEAD, files: SEC, visibility: 'unknown',
    });
    expect(v.ok).toBe(false);
    const e = v.errors.join(' ');
    expect(e).toMatch(/the `review:` line counts OPEN findings/);
    expect(e).toMatch(/COULD NOT BE DETERMINED/);
  });

  it('does NOT add that diagnosis when the repo IS known to be public', () => {
    // The discriminator: a public repo is a determined answer, so the advice about an
    // undeterminable property would be noise — and noise is how advice stops being read.
    const e = pub({ gates: G, review: '1 opus round, no findings', security: SEC_COUNT }).errors.join(' ');
    expect(e).toMatch(/counts OPEN findings/);
    expect(e).not.toMatch(/COULD NOT BE DETERMINED/);
  });

  it('ACCEPTS the count-free form everywhere, in both fields', () => {
    for (const visibility of ['public', 'private', 'unknown']) {
      const v = evaluate({
        body: record({ gates: G, review: '1 opus round, findings filed privately', security: 'own round (opus), findings filed privately' }),
        head: HEAD, files: SEC, visibility,
      });
      expect(v.ok, `${visibility}: ${(v.errors ?? []).join(' ')}`).toBe(true);
    }
  });

  it('⛔ does NOT echo the refused value back — an Actions log is public text too', () => {
    // The message is printed in a public Actions log, and the value is the count being refused:
    // quoting it back would publish the number in the course of refusing it. The repo's own
    // precedent says so out loud — public-repo-guard names a commit by its short SHA alone,
    // "never by its subject line". So the message carries the FIELD NAME and nothing else.
    const e = pub({ gates: G, review: '1 opus round, no findings', security: SEC_COUNT }).errors.join(' ');
    expect(e).toMatch(/the `security:` line counts OPEN findings/);
    expect(e).not.toMatch(/2 findings/);
    expect(e).not.toMatch(/1 filed/);
  });

  it('still ACCEPTS `all fixed` in public — nothing is open, so there is nothing to hide', () => {
    const v = pub({ gates: G, review: '1 opus round, 2 findings, all fixed', security: 'own round (opus), 2 findings, all fixed' });
    expect(v.ok, (v.errors ?? []).join(' ')).toBe(true);
  });

  it('⛔ keeps the TEMPLATE from teaching the form the check now refuses', () => {
    // The template's `security:` example used to read `1 finding, 1 filed`, so an author following
    // it produced exactly what this cut forbids — a false red earned by reading the docs. The
    // other direction of the same trap: a template that still says `filed` while the check refuses
    // it is a documented lie, and nothing else notices.
    const tpl = readFileSync(new URL('../.github/pull_request_template.md', import.meta.url), 'utf8');
    expect(tpl).toContain('findings filed privately');
    expect(tpl).not.toMatch(/`security:[^`]*\d+ filed`/);
  });
});

describe('a PUBLIC body does not count open findings in its prose either', () => {
  // The witness, measured before this check existed: a valid record plus this sentence was green.
  const COUNTED = 'The security round left 2 findings filed in the register.';
  const withProse = (line: string) => record().replace('Something.', line);

  it('REFUSES a count in the prose on a public repo — and on an unknown one', () => {
    for (const visibility of ['public', 'unknown'] as const) {
      const v = evaluate({ body: withProse(COUNTED), head: HEAD, files: CODE, visibility });
      expect(v.ok, visibility).toBe(false);
      expect(v.errors.join('\n')).toContain('paragraph at line 3');
      if (visibility === 'unknown') expect(v.errors.join('\n')).toContain('could not be determined');
      else expect(v.errors.join('\n')).not.toContain('could not be determined');
    }
  });

  it('never echoes the count into the log it writes', () => {
    const v = evaluate({ body: withProse(COUNTED), head: HEAD, files: CODE, visibility: 'public' });
    expect(v.errors.join('\n')).not.toContain('2 findings');
  });

  it('accepts the prescribed number-free form, and the private repo', () => {
    expect(evaluate({ body: withProse('Findings outside this change are filed privately.'), head: HEAD, files: CODE, visibility: 'public' }).ok).toBe(true);
    expect(evaluate({ body: withProse(COUNTED), head: HEAD, files: CODE, visibility: 'private' }).ok).toBe(true);
  });

  it('applies on a docs-only diff without a record too — prose is published there as well', () => {
    const v = evaluate({ body: `## Docs\n\n${COUNTED}\n`, head: HEAD, files: ['docs/x.md'], visibility: 'public' });
    expect(v.ok).toBe(false);
  });

  it('leaves a bot body alone, like the field rule', () => {
    expect(evaluate({ body: withProse(COUNTED), head: HEAD, files: CODE, author: 'dependabot[bot]', visibility: 'public' }).ok).toBe(true);
  });

  it('reads all three forms, and the calibrated exclusions stay out', () => {
    for (const hit of ['2 findings filed', '1 filed', '3 security findings filed', '2 open findings', '4 offene Befunde', '2 gaps remain open', '3 findings are still open', '2 Befunde bleiben offen']) {
      expect(proseOpenCountLines(hit), hit).toEqual([1]);
    }
    for (const miss of ['findings filed privately', '0 filed', 'core#1274 filed', 'v1.2 filed', 'the 3 issues filed by users', '9 of 17 deferred tools', '5 findings, all fixed', 'x2 filed']) {
      expect(proseOpenCountLines(miss), miss).toEqual([]);
    }
  });

  it('a valid record is not a prose hit, and nothing that LOOKS like a record hides prose', () => {
    expect(proseOpenCountLines(record())).toEqual([]);
    // Review findings against the first version, which skipped from an opener to the next fence:
    // a second, unterminated opener after a valid record hid everything after it…
    const fence = '`'.repeat(3) + 'gate-record';
    const unterminated = `${record()}\n${fence}\n\n${COUNTED}\n`;
    expect(evaluate({ body: unterminated, head: HEAD, files: CODE, visibility: 'public' }).ok).toBe(false);
    // …and so did an opener inside an HTML comment, which the record parser strips.
    const commented = `<!--\n${fence}\n-->\n\n${COUNTED}\n\n${record()}`;
    expect(evaluate({ body: commented, head: HEAD, files: CODE, visibility: 'public' }).ok).toBe(false);
    // On a docs diff the bare unterminated opener was enough.
    expect(evaluate({ body: `${fence}\n\n${COUNTED}\n`, head: HEAD, files: ['docs/x.md'], visibility: 'public' }).ok).toBe(false);
  });

  it('reads a count that markdown or a line break splits up', () => {
    for (const text of ['**2** findings filed', '_2_ open findings', '`2` findings filed', '[2 findings](https://x) filed', 'left\n2\nfindings filed', 'two lines: 2 findings\nwere filed']) {
      expect(proseOpenCountLines(text), JSON.stringify(text)).toHaveLength(1);
    }
    // What GitHub renders as text around the number: inline HTML, an entity, a hard break, a
    // zero-width character.
    for (const text of ['left <b>2</b> findings filed', 'left 2&nbsp;findings filed', 'left 2\\\nfindings filed', 'left 2\u200B findings filed',
      'left 2\\\r\nfindings filed', 'left 2&#8203; findings filed', 'left 2&ensp;findings filed', 'left &#50; findings filed', 'left &#x32; findings filed',
      // a plain `<` and a later `>` are text, not a tag
      'p95 < 300ms, 2 findings filed -> register', 'x < y; 2 open findings => later']) {
      expect(proseOpenCountLines(text), JSON.stringify(text)).toHaveLength(1);
    }
    // A count inside an HTML comment is still in the public raw body.
    expect(proseOpenCountLines('<!-- 2 findings filed -->')).toEqual([1]);
    expect(proseOpenCountLines('<!--\n2 findings filed\n-->')).toEqual([1]);
    // ...and a comment INSIDE a count is hidden as rendered, so the count still reads.
    expect(proseOpenCountLines('2 findings <!-- x --> filed')).toEqual([1]);
    expect(proseOpenCountLines('<a <!-- x --> 2 findings filed >')).toEqual([1]);
    // Any digit script reads as its value, a zero in any script stays a zero.
    expect(proseOpenCountLines('left ٢ findings filed')).toEqual([1]);
    expect(proseOpenCountLines('left २ findings filed')).toEqual([1]);
    expect(proseOpenCountLines('left 𝟐 findings filed')).toEqual([1]);
    expect(proseOpenCountLines('left ٠ findings filed')).toEqual([]);
    // Two digit sets that abut (U+116D0 and U+116DA): the second set's 2 is 2, not 12.
    expect(proseOpenCountLines(`left ${String.fromCodePoint(0x116dc)} findings filed`)).toEqual([1]);
    expect(proseOpenCountLines(`left ${String.fromCodePoint(0x116da)} findings filed`)).toEqual([]);
    expect(proseOpenCountLines('left ١٠ findings filed')).toEqual([1]);
    // An entity naming a fullwidth digit is folded after decoding.
    expect(proseOpenCountLines('left &#xFF12; findings filed')).toEqual([1]);
    // ...without the fold taking away a boundary the unfolded text had.
    expect(proseOpenCountLines('2 filed&#xFF12;')).toEqual([1]);
    expect(proseOpenCountLines('&#xFF41;2 findings filed')).toEqual([1]);
    // An entity outside Unicode does not throw.
    expect(proseOpenCountLines('left &#99999999; 2 findings filed')).toEqual([1]);
    // …but a date ending one line does not meet the next one's words. (A bare `step 2` ending a
    // line still would — joined, it IS a count, and nothing in the text says otherwise.)
    for (const text of ['Merged 2026-10-14\nfindings filed privately', 'tag v2.15.4\nfindings filed privately']) {
      expect(proseOpenCountLines(text), JSON.stringify(text)).toEqual([]);
    }
    // A blank line ends the paragraph: the number and the noun are then two statements.
    expect(proseOpenCountLines('we found 2\n\nfindings filed privately')).toEqual([]);
  });

  it('reads the shapes the review measured passing: "were filed", "filed N", "unresolved"', () => {
    for (const hit of ['2 findings were filed', '3 gaps have been filed', 'we filed 2 findings', 'filed 4 security findings', '2 findings remain unresolved']) {
      expect(proseOpenCountLines(hit), hit).toEqual([1]);
    }
    expect(proseOpenCountLines('filed 0 findings')).toEqual([]);
  });

  it('folds fullwidth digits (NFKC) and reads a CRLF body', () => {
    expect(proseOpenCountLines('２ findings filed')).toEqual([1]);
    expect(proseOpenCountLines('intro\r\n\r\n2 findings\r\nfiled\r\n')).toEqual([3]);
  });

  it('a line carrying the allow marker opts out, and only that line', () => {
    const marker = ['public-repo-guard', 'allow'].join(':');
    expect(proseOpenCountLines(`${COUNTED} <!-- ${marker} -->`)).toEqual([]);
    expect(proseOpenCountLines(`${COUNTED} <!-- ${marker} -->\n${COUNTED}`)).toEqual([2]);
    // The marker hides its own line, not the paragraph: a count split around it is still read.
    expect(proseOpenCountLines(`we left 2\nquoted: 1 filed <!-- ${marker} -->\nfindings filed`)).toEqual([1]);
  });

  it('the shipped template passes its own rule', () => {
    const template = readFileSync(fileURLToPath(new URL('../.github/pull_request_template.md', import.meta.url)), 'utf8');
    expect(proseOpenCountLines(template)).toEqual([]);
  });
});

describe('scripts/guard-patterns/ — vendored by the private repo', () => {
  const dir = new URL('../scripts/guard-patterns/', import.meta.url);
  // Every file but the README is vendored and run, whatever its extension.
  const files = readdirSync(fileURLToPath(dir), { withFileTypes: true })
    .filter((e) => e.isFile() && e.name !== 'README.md').map((e) => e.name);

  it('holds the prose scanner gate-record runs', async () => {
    expect(files).toContain('prose-open-count.mjs');
    const mod = await import('../scripts/guard-patterns/prose-open-count.mjs');
    expect(mod.proseOpenCountLines).toBe(proseOpenCountLines);
  });

  it('holds the legal sign-off reader gate-record runs, and its cases', async () => {
    expect(files).toEqual(expect.arrayContaining(['legal-sign-off.mjs', 'legal-sign-off.cases.json']));
    const mod = await import('../scripts/guard-patterns/legal-sign-off.mjs');
    expect(mod.approvedVerdict).toBe(approvedVerdict);
    expect(mod.LEGAL_APPROVERS).toBe(LEGAL_APPROVERS);
  });

  // The private repo runs these files standalone; an import would break its copy, not this one.
  it.each(files)('%s imports nothing', (f) => {
    const src = readFileSync(fileURLToPath(new URL(f, dir)), 'utf8');
    // Static import, dynamic import, re-export (`export … from`, also over several lines), require,
    // getBuiltinModule.
    // `import.meta` is not a dependency.
    expect(src).not.toMatch(/^\s*import(?!\.meta)\b|\bimport\s*\(|\bexport\b[^;]*?\bfrom\s*['"]|\brequire\s*\(|getBuiltinModule/m);
  });
});

describe('proseOpenCountLines — a hyphen before the number', () => {
  it('reads `step-2 filed` as no count, whichever hyphen it is written with', () => {
    for (const h of ['-', '‐', '‑']) expect(proseOpenCountLines(`See step${h}2 filed under docs.`), JSON.stringify(h)).toEqual([]);
    expect(proseOpenCountLines('See step 2 filed under docs.')).toEqual([1]);
  });
});

// One pass, measured as a ratio, not a wall-clock budget: the shape read 40,000 times must take
// less than 8 times as long as 10,000 times (linear is 4, quadratic 16). A fixed 1,500 ms failed
// on a busy shared box although the read was linear (the slowest shape takes about 1 s alone).
// The short and long reads alternate, three of each, and the best of each side counts, so a load
// change on the box hits both sides alike and a single pause drops out. The short side counts at
// least 10 ms: for a shape whose 10,000 read is faster than that, the check is a fixed 80 ms bound
// on the 40,000 read.
function expectLinear(shape: string): void {
  const shortText = shape.repeat(10_000);
  const longText = shape.repeat(40_000);
  const timed = (text: string): number => {
    const start = performance.now();
    proseOpenCountLines(text);
    return performance.now() - start;
  };
  let short = Infinity;
  let long = Infinity;
  for (let i = 0; i < 3; i++) {
    short = Math.min(short, timed(shortText));
    long = Math.min(long, timed(longText));
  }
  expect(long / Math.max(short, 10)).toBeLessThan(8);
}

describe('proseOpenCountLines — the markdown link strip and long mark runs', () => {
  // The count is assembled, so this file carries no literal count for a text check to read.
  const W = 'findings';
  const V = 'filed';
  it('reads a count next to a long mark run, which is cut to 30 marks', () => {
    expect(proseOpenCountLines(`2 ${W} ${V} a${'\u0301'.repeat(500)}`)).toEqual([1]);
  });

  it('takes out one link target, so a count around a link still reads', () => {
    expect(proseOpenCountLines(`The round left [2](https://example.invalid/a) ${W} ${V}.`)).toEqual([1]);
    expect(proseOpenCountLines('See [the PR](https://example.invalid/pr) and [docs](https://example.invalid/d).')).toEqual([]);
  });

  it('ends a target where the next link begins, not at a `)` further on', () => {
    // An unclosed target stops at the next `](`, so the count after it stays.
    expect(proseOpenCountLines(`[a](b [2](https://example.invalid/c) ${W} ${V}`)).toEqual([1]);
  });

  it('still takes out a target with a title', () => {
    expect(proseOpenCountLines(`The round left [2](https://example.invalid/a "the round") ${W} ${V}.`)).toEqual([1]);
    expect(proseOpenCountLines('See [docs](https://example.invalid/d "Docs") here.')).toEqual([]);
  });

  it('keeps a `]` inside a target, as CommonMark does, so the count around the link still reads', () => {
    expect(proseOpenCountLines(`2 [${W}](https://example.invalid/a]b) ${V}`)).toEqual([1]);
  });

  // Long runs of every markup shape the reader takes apart, each read in one pass. The last two
  // are combining marks, raw and as entities: runs of them are cut to stream-safe length.
  it.each(['](', '[x](y', '](a]', '<a ', '&#x1', '&#1', '**2**', '<!--', '1 findings ', '\\',
    '\u0316\u0301', '&#x316;&#x301;', '\uFF9E\u0316', '\u0301\uFF9E\u0316', '\uFF9F\u0301',
    '&#xFF9E;&#x316;', '](a "', '](a "b" ', ']](((', '](]]('])(
    'reads 40,000 × %j in one pass', (shape) => {
      expectLinear(shape);
    }, 30_000);
});

describe('proseOpenCountLines — the parentheses after a link', () => {
  // The count is assembled, so this file carries no literal count for a text check to read.
  const W = 'findings';
  const V = 'filed';
  const C = `2 ${W} ${V}`;

  it.each([
    ['a "double" title', `See [x](https://example.invalid/a "${C}").`],
    ["a 'single' title", `See [x](https://example.invalid/a '${C}').`],
    ['a (paren) title', `See [x](https://example.invalid/a (${C})).`],
    ['a title with a space before the `)`', `See [x](https://example.invalid/a "${C}" ).`],
    ['a title with an escaped quote', `See [x](https://example.invalid/a "q \\" ${C}").`],
    ['an image title', `See ![x](https://example.invalid/a.png "${C}").`],
  ])('reads a count inside %s: the raw body carries it', (_label, text) => {
    expect(proseOpenCountLines(text)).toEqual([1]);
  });

  it('reads a count in parentheses that are not a link target: GitHub shows that text', () => {
    expect(proseOpenCountLines(`See [a](b ${C}).`)).toEqual([1]);
    expect(proseOpenCountLines(`See [a](https://example.invalid/b] ${C}).`)).toEqual([1]);
  });

  it('reads each title on its own, so two titles never form one count', () => {
    expect(proseOpenCountLines(`[x](https://example.invalid/a "2") and [y](https://example.invalid/b "${W} ${V}").`)).toEqual([]);
    // A tag opened in one title and closed in the next must not join them either.
    expect(proseOpenCountLines(`[x](u "2 <a") [y](v "> ${W} ${V}")`)).toEqual([]);
    expect(proseOpenCountLines(`[x](u "2 <!--") [y](v "--> ${W} ${V}")`)).toEqual([]);
  });

  // A title of any form is taken out of the RENDERED text, so it cannot split a count around it.
  it.each([
    ['a "double" title', '"the round"'],
    ["a 'single' title", "'the round'"],
    ['a (paren) title', '(the round)'],
    ['a title with an escaped quote', '"the \\" round"'],
    ['a title with a space before the `)`', '"the round" '],
  ])('reads a count around a link with %s', (_label, title) => {
    expect(proseOpenCountLines(`The round left [2](https://example.invalid/a ${title}) ${W} ${V}.`)).toEqual([1]);
  });

  // Links GitHub renders that the CommonMark reading here does not take apart: the bounded
  // reading still finds the count, as the scan did before.
  it.each([
    ['a `<` inside the target', '[2](https://example.invalid/a<b)'],
    ['a query with `<`', '[2](https://example.invalid/?q=a<b)'],
    ['an ideographic space in the target', '[2](https://example.invalid/a\u3000b)'],
    ['a no-break space in the target', '[2](https://example.invalid/a\u00A0b)'],
  ])('reads a count after a link with %s', (_label, link) => {
    expect(proseOpenCountLines(`The round left ${link} ${W} ${V}.`)).toEqual([1]);
  });

  // Each title form is recognised as a title, so its text never stays in the rendered reading,
  // where a tag opened in one title and closed in the next would join them into one count.
  it.each([
    ['"double"', (t: string) => `"${t}"`],
    ["'single'", (t: string) => `'${t}'`],
    ['(paren)', (t: string) => `(${t})`],
    ['escaped-quote', (t: string) => `"q \\" ${t}"`],
    ['space-before-paren', (t: string) => `"${t}" `],
  ])('keeps two %s titles apart across a tag', (_label, title) => {
    expect(proseOpenCountLines(`[x](u ${title('2 <a')}) [y](v ${title(`> ${W} ${V}`)})`)).toEqual([]);
  });

  it('still reads a count around a titled link, and passes one without a count', () => {
    expect(proseOpenCountLines(`The round left [2](https://example.invalid/a "the round") ${W} ${V}.`)).toEqual([1]);
    expect(proseOpenCountLines(`2 [${W}](<https://example.invalid/a b> "t") ${V}`)).toEqual([1]);
    expect(proseOpenCountLines('See [docs](https://example.invalid/d "Docs") and [x](<a b>).')).toEqual([]);
  });

  it.each(['](a "', '](a "b") ', "](a '", '](a (', '](<', '](a "\\', '](a     ', '](a "b" "', '[x](u "t") '])(
    'reads 40,000 × %j in one pass', (shape) => {
      expectLinear(shape);
    }, 30_000);
});

describe('proseOpenCountLines — escapes and parentheses inside a link', () => {
  // The count is assembled, so this file carries no literal count for a text check to read.
  const W = 'findings';
  const V = 'filed';

  it.each([
    ['balanced parentheses in the target', `[2](https://example.invalid/a(b)) ${W} ${V}`],
    ['balanced parentheses and a title', `[2](https://example.invalid/a(b) "t") ${W} ${V}`],
    ['an escaped `)` in the target', `[2](https://example.invalid/a\\)) ${W} ${V}`],
    ['an empty link text', `2 [](https://example.invalid/a(b)) ${W} ${V}`],
    ['an image as the link text', `[![2](https://example.invalid/i(b).png)](https://example.invalid/a) ${W} ${V}`],
    ['parentheses two deep', `[2](https://example.invalid/u(a(b))) ${W} ${V}`],
    ['parentheses five deep and a title', `[2](u(a(b(c(d(e))))) "t") ${W} ${V}`],
    ['an escape inside parentheses', `[2](u(a\\)b)) ${W} ${V}`],
    ['a `<` after the first character', `[2](a<(b)) ${W} ${V}`],
    ['a `<` and an escape', `[2](a<b\\)) ${W} ${V}`],
    ['a `)` as an entity', `[2](u&#41;) ${W} ${V}`],
    ['a `(` as an entity before parentheses', `[2](a&#40;b(c)) ${W} ${V}`],
    ['a (paren) title after parentheses', `[2](u(b) (t)) ${W} ${V}`],
    ['a tag inside parentheses', `[2](u(<i>)) ${W} ${V}`],
    ['a comment inside parentheses and a title', `[2](u(<!--x-->) "t") ${W} ${V}`],
    ['a named space entity inside parentheses', `[2](u(a&nbsp;b)) ${W} ${V}`],
  ])('reads a count split by a link with %s', (_label, body) => {
    expect(proseOpenCountLines(body)).toEqual([1]);
  });

  it.each([
    ['decimal', '&#34;'],
    ['hex', '&#x22;'],
    ['hex, upper case', '&#X22;'],
  ])('reads a count between %s quote entities in link parentheses', (_label, q) => {
    expect(proseOpenCountLines(`See [a](https://example.invalid/b ${q}2 ${W} ${V}${q}) here.`)).toEqual([1]);
  });

  // A title the tag strip would take with its surroundings is read as its own view, for each
  // link reading that finds it.
  it.each([
    ['after parentheses', `[<i a](u(b) '2 ${W} ${V}') >`],
    ['after a `<` LINK refuses', `[a](u(<b) '2 ${W} ${V}') x >`],
    ['after parentheses two deep', `[<i a](u(a(b)) '2 ${W} ${V}') >`],
  ])('reads a count in a title inside a tag %s', (_label, body) => {
    expect(proseOpenCountLines(body)).toEqual([1]);
  });

  // The wider target must not swallow a real link that the narrower one strips.
  it.each([
    ['a `<`', `x](a<b '[2](c(d)') ${W} ${V}`],
    ['nested parentheses', `x](a(b(c)) '[2](c(d)') ${W} ${V}`],
  ])('reads a link inside a stray target with %s', (_label, body) => {
    expect(proseOpenCountLines(body)).toEqual([1]);
  });

  it('passes such links without a count', () => {
    expect(proseOpenCountLines('See [a](https://example.invalid/a(b)) and [c](d\\) "e").')).toEqual([]);
    expect(proseOpenCountLines('See [a](https://example.invalid/b &#34;Docs&#34;).')).toEqual([]);
  });

  it.each(['](a(b)', '](a(', '](a\\', '](a(b', '](a(\\', '](&#34;', '](a &#34;', '](a(b) "', '[a](b &#34;c&#34;) ',
    '](a((((', '](a<(', '](a&#41;'])(
    'reads 40,000 × %j in one pass', (shape) => {
      expectLinear(shape);
    }, 30_000);
});

describe('gate-record — wording about open work in title, body and commit messages', () => {
  const PUT_OFF = 'Marking it revoked comes with the admin route of the next change.';

  it('warns about the body, by line, and does not fail the check', () => {
    const body = `${record()}\n${PUT_OFF}\n`;
    const v = evaluate({ body, head: HEAD, files: CODE });
    expect(v.ok).toBe(true);
    const line = body.split('\n').indexOf(PUT_OFF) + 1;
    expect(v.warnings).toEqual([expect.stringContaining(`the body may say that work is left open or put off (line ${line})`)]);
    expect(JSON.stringify(v.warnings)).not.toContain('admin route');
  });

  it('warns about the title and about each commit message, naming the commit', () => {
    const v = evaluate({
      body: record(),
      title: 'Check the grant; the admin route is a separate change',
      commits: [{ sha: 'abc1234', message: 'Fix x\n\nClean.' }, { sha: 'def5678', message: `Fix y\n\n${PUT_OFF}` }],
      head: HEAD,
      files: CODE,
    });
    expect(v.ok).toBe(true);
    expect(v.warnings).toHaveLength(2);
    expect(v.warnings?.[0]).toContain('the TITLE may say');
    expect(v.warnings?.[1]).toContain('the message of commit def5678 may say');
    expect(v.warnings?.[1]).toContain('(line 3)');
  });

  it('a warning rides along with a refusal, and a clean PR carries none', () => {
    // Both ways a check can refuse: a field the record check rejects, and a body rule of this wrapper.
    const v = evaluate({ body: `${record({ delta: '' })}\n${PUT_OFF}`, head: HEAD, files: CODE });
    expect(v.ok).toBe(false);
    expect(v.warnings).toHaveLength(1);
    const id = ['DEF', 'example-row'].join('-');
    const w = evaluate({ body: `${record()}\nSee ${id}.\n${PUT_OFF}`, head: HEAD, files: CODE });
    expect(w.ok).toBe(false);
    expect(w.errors?.join(' ')).toContain('names a register row');
    expect(w.warnings).toHaveLength(1);
    expect(evaluate({ body: record(), title: 'Fix the thing', commits: [{ sha: 'a1', message: 'Fix' }], head: HEAD, files: CODE }).warnings).toBeUndefined();
  });

  it('not in a private repo or for a bot', () => {
    const body = `${record()}\n${PUT_OFF}`;
    expect(evaluate({ body, head: HEAD, files: CODE, visibility: 'private' }).warnings).toBeUndefined();
    expect(evaluate({ body, head: HEAD, files: CODE, author: 'dependabot[bot]' }).warnings).toBeUndefined();
  });

  it("the template's skeleton is silent; only its explanations of these rules would warn", () => {
    // Those paragraphs talk about this vocabulary on purpose. A body keeps the skeleton (the
    // headings and the fenced record) and replaces the explanations; measured over 300 merged
    // bodies, none kept them.
    const tpl = readFileSync(fileURLToPath(new URL('../.github/pull_request_template.md', import.meta.url)), 'utf8');
    const skeleton = tpl.split('\n').filter((l) => /^(## |```|[a-z]+: <)/.test(l)).join('\n');
    expect(skeleton).toContain('closes: <none');
    expect(openWorkWarnings({ body: skeleton })).toEqual([]);
  });

  it('reads `git log --format=%h%x1f%B%x1e` into commits', () => {
    const raw = 'abc1234\x1fFirst\n\nbody one\n\x1e\ndef5678\x1fSecond\n\x1e\n';
    expect(parseCommits(raw)).toEqual([
      { sha: 'abc1234', message: 'First\n\nbody one\n' },
      { sha: 'def5678', message: 'Second\n' },
    ]);
    expect(parseCommits('')).toEqual([]);
    // A message may carry the separator bytes. Whatever follows them is not a commit, and its
    // text never becomes the SHA that the warning prints.
    const forged = 'a38223e\x1finnocent\x1e\nzzz\n::error::forged\x1fWhat this does not cover\n\x1e\n';
    expect(parseCommits(forged)).toEqual([{ sha: 'a38223e', message: 'innocent' }]);
    // A record without the field separator is not a commit, even when its text looks like a SHA.
    expect(parseCommits('a38223e\x1fok\x1e\ndeadbeef0\x1e')).toEqual([{ sha: 'a38223e', message: 'ok' }]);
  });

  it('the CLI prints the warning as a workflow annotation and exits 0', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gr-warn-'));
    const script = fileURLToPath(new URL('../scripts/gate-record.mjs', import.meta.url));
    try {
      const ev = join(dir, 'event.json');
      const files = join(dir, 'files.txt');
      const commits = join(dir, 'commits.txt');
      // The head is a commit of the checkout the script runs in: a head it lacks is refused (exit 2).
      const old = oldBase();
      // The record carries a `ux:` line, so this test stays about commit wording.
      writeFileSync(ev, JSON.stringify({ pull_request: { title: 'Fix the thing', body: record({ ux: 'reviewed U-001', head: old.sha.slice(0, 8) }) } }));
      writeFileSync(files, CODE.join('\n'));
      writeFileSync(commits, `abc1234\x1fFix\n\n${PUT_OFF}\n\x1e\n`);
      const env = { ...process.env };
      delete env.REPO_PRIVATE;
      delete env.GITHUB_REPOSITORY;
      const r = spawnSync(process.execPath, [script, '--event-file', ev, '--commits-file', commits, '--head', old.sha, '--base', old.sha, '--files-file', files, '--repo-visibility', 'public'], { cwd: old.dir, encoding: 'utf8', env });
      rmSync(old.dir, { recursive: true, force: true });
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(r.stdout).toMatch(/^::warning::gate-record: the message of commit abc1234 may say/m);
      expect(r.stdout).not.toContain('admin route');
      expect(r.stdout).toContain('gate-record: ok');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('gate-record — the `ux:` line', () => {
  const SELF = `// script\n${UX_LINE_MARK}{ files }) {}\n`;
  /** A `read` over commit → path → text; a commit missing from the map throws, as git does. */
  function reader(tree: Record<string, Record<string, string>>) {
    return (sha: string, path: string): string | null => {
      const at = tree[sha];
      if (!at) throw new Error(`no commit ${sha}`);
      return at[path] ?? null;
    };
  }
  const B = 'b'.repeat(40);
  const H = 'c'.repeat(40);
  const F = 'src/core/x.ts';
  const owed = (files: string[], base: Record<string, string>, head: Record<string, string>) =>
    uxOwed({ files, base: B, head: H, read: reader({ [B]: { [UX_SELF_PATH]: SELF, ...base }, [H]: head }) });
  const added = (line: string, before = 'a\nb') => owed([F], { [F]: before }, { [F]: `${before}\n${line}` });

  describe('when the line is owed at all', () => {
    it('every code change owes it, a docs-only diff does not, and reads nothing', () => {
      const boom = () => { throw new Error('read'); };
      expect(uxOwed({ files: ['docs/a.md', 'README.md'], base: B, head: H, read: boom })).toEqual({ line: false, review: false, why: [] });
      expect(owed([F], { [F]: 'a' }, { [F]: 'b' })).toEqual({ line: true, review: false, why: [] });
    });

    it('a test-only diff owes the line, never a review, and its files are not read', () => {
      const r = uxOwed({ files: ['tests/x.test.ts', 'tests/helpers/repo.ts', 'src/core/a.test.ts'], base: B, head: H, read: reader({ [B]: { [UX_SELF_PATH]: SELF }, [H]: {} }) });
      expect(r).toEqual({ line: true, review: false, why: [] });
    });

    it('OLD case — the script at the merge base has no ux line: nothing owed, and said so', () => {
      const read = reader({ [B]: { [UX_SELF_PATH]: '// gate-record without it\n' }, [H]: {} });
      const r = uxOwed({ files: [F], base: B, head: H, read });
      expect(r).toEqual({ line: false, review: false, why: [], predates: true });
      const v = evaluate({ body: record(), head: HEAD, files: CODE, ux: r, visibility: 'public' });
      expect(v.ok).toBe(true);
      expect(v.notes.join('\n')).toContain('predates the `ux:` line');
      expect(uxOwed({ files: [F], base: B, head: H, read: reader({ [B]: {}, [H]: {} }) }).predates).toBe(true);
    });

    it('NEW case — the same diff on a base that has the line owes it', () => {
      const r = owed([F], { [F]: 'a' }, { [F]: 'b' });
      expect(r.line).toBe(true);
      expect(r.predates).toBeUndefined();
      const v = evaluate({ body: record(), head: HEAD, files: CODE, ux: r, visibility: 'public' });
      expect(v.ok).toBe(false);
      expect(v.errors.join('\n')).toContain('needs a `ux:` line');
    });
  });

  describe('when it must be a REVIEW: a line the head adds', () => {
    it.each([
      ['a refusal', 'export const CONTAINED_READ_REFUSAL = x;'],
      ['a refusal', 'const SAVE_REFUSED = 1;'],
      ['a refusal', 'if (theirs !== null) return refuse(theirs);'],
      ['a refusal', '  refuseMemberConnection(holder, principal);'],
      ['a confirmation', 'await askUser(question);'],
      ['a confirmation', "const r = ask_user('x');"],
      ['a confirmation', 'requestConfirmation(call);'],
      ["a confirmation", "kind: 'input_required',"],
      ['a confirmation', 'const x = { inputRequired: true };'],
      ['a confirmation', "if (!window.confirm('Delete?')) return;"],
      ['a state the user has to see', 'if (session.contained) return;'],
      ['a state the user has to see', "status = 'awaiting_approval';"],
      ['a state the user has to see', "visibility: 'private_only',"],
    ])('%s: `%s`', (kind, line) => {
      expect(added(line)).toEqual({ line: true, review: true, why: [`${F} adds ${kind}`] });
    });

    it.each([
      "return 'Blocked: the owner has to allow this first.';",
      'throw new Error(`Not allowed here: ${x}`);',
    ])('a refusal text: `%s`', (line) => {
      expect(added(line)).toEqual({ line: true, review: true, why: [`${F} adds a refusal`] });
    });

    it.each([
      "'chat.refused_here': { de: 'Gesperrt', en: 'Locked' },",
      "  'mail.send_error': { de: 'x', en: 'y' },",
      "\"tasks.empty\": { de: 'Keine', en: 'None' },",
      "'a.confirm_delete': { de: 'x' },",
      "'a.is_locked': { de: 'x' },",
      "'a.not_allowed': { de: 'x' },",
      "'a.forbidden_here': { de: 'x' },",
      "'a.denied': { de: 'x' },",
    ])('a new user text that says what to do next: `%s`', (line) => {
      expect(added(line)).toEqual({ line: true, review: true, why: [`${F} adds a user text that says what to do next`] });
    });

    it('a new page or component is a new flow; the same path changed is not', () => {
      for (const f of ['packages/web-ui/src/routes/app/x/+page.svelte', 'packages/web-ui/src/routes/app/+layout.svelte', 'packages/web-ui/src/routes/+error.svelte', 'packages/web-ui/src/lib/components/X.svelte', 'packages/web-ui/src/lib/components/settings/Y.svelte']) {
        expect(owed([f], {}, { [f]: '<div/>' })).toEqual({ line: true, review: true, why: [`${f} is a new page or component`] });
        expect(owed([f], { [f]: '<div/>' }, { [f]: '<p/>' }).review).toBe(false);
      }
    });
  });

  describe('when a review is NOT owed: the self-declared answers suffice', () => {
    it.each([
      ['an import', "import { refuseX, CONTAINED_READ_REFUSAL } from './containment.js';"],
      ['a re-export', "export { FOO_REFUSAL } from './a.js';"],
      ['a star re-export', "export * from './FOO_REFUSAL.js';"],
      ['a type', 'type R = typeof CONTAINED_READ_REFUSAL;'],
      ['an exported interface', 'export interface Refused { contained: boolean }'],
      ['a registry entry', "{ name: 'EXACT_ATTACH_REFUSALS', contractFile: 'http.ts' },"],
      ['a comment', ' * Refuses the call; askUser is not reached.'],
      ['a line comment', '// refuse(x) used to be here'],
      ['a REMOVED refusal', null],
      ['a MOVED refusal', 'MOVED'],
      ['a changed value of an existing i18n key', 'I18N'],
    ])('%s', (_what, line) => {
      const refusal = "return refuse('no');";
      if (line === null) { expect(owed([F], { [F]: `a\n${refusal}` }, { [F]: 'a' }).review).toBe(false); return; }
      if (line === 'MOVED') { expect(owed([F], { [F]: `${refusal}\na` }, { [F]: `a\n${refusal}` }).review).toBe(false); return; }
      if (line === 'I18N') {
        expect(owed([F], { [F]: "'a.refused': { de: 'Alt', en: 'Old' }," }, { [F]: "'a.refused': { de: 'Neu', en: 'New' }," }).review).toBe(false);
        return;
      }
      expect(added(line).review).toBe(false);
    });

    it('a DUPLICATED refusal is an addition', () => {
      const refusal = "return refuse('no');";
      expect(owed([F], { [F]: `${refusal}\na` }, { [F]: `${refusal}\na\n${refusal}` }).review).toBe(true);
    });

    it('an entry over several lines, or `en` first, is read as one key', () => {
      expect(added("'triggers.stop_forbidden2': {\n  de: 'Nein', en: 'No' },").why).toEqual([`${F} adds a user text that says what to do next`]);
      expect(added("'a.error_x': { en: 'x', de: 'y' },").review).toBe(true);
    });

    it('a key the base names only in passing is still new: it must be there AS a key', () => {
      expect(owed([F], { [F]: "// t('a.error_x')" }, { [F]: "// t('a.error_x')\n'a.error_x': { de: 'x' }," }).review).toBe(true);
    });

    it('a JSON bundle is compared by key PATH: a new nested key, a changed confirmation, a bundle it cannot parse', () => {
      const J = 'packages/web/src/i18n/de.json';
      expect(owed([J], { [J]: '{"a":{"b":"x"}}' }, { [J]: '{"a":{"b":"x","error_blocked":"y"}}' }).why).toEqual([`${J} adds a user text that says what to do next`]);
      // The same leaf name under another parent is a new key.
      expect(owed([J], { [J]: '{"a":{"confirm":"x"}}' }, { [J]: '{"a":{"confirm":"x"},"b":{"confirm":"y"}}' }).review).toBe(true);
      expect(owed([J], { [J]: '{"a":{"confirm":"x"}}' }, { [J]: '{"a":{"confirm":"y"}}' }).why).toEqual([`${J} changes what a confirmation asks the user to agree to`]);
      expect(owed([J], { [J]: '{"a":{"title":"x"}}' }, { [J]: '{"a":{"title":"y"}}' }).review).toBe(false);
      expect(owed([J], { [J]: '{"a":1}' }, { [J]: '{"a":' }).why[0]).toContain('cannot parse');
      expect(uxJsonKeyChanges(null, '{"x":{"y":1}}')).toEqual({ added: ['x.y'], changed: [] });
    });

    it('a changed confirmation over SEVERAL lines owes a review too: only its text lines change', () => {
      const entry = (de: string) => `\t'settings.google.claim_confirm': {\n\t\tde: '${de}',\n\t\ten: 'B',\n\t},\n\t'other.title': {\n\t\tde: 'T',\n\t},`;
      expect(owed([F], { [F]: entry('A') }, { [F]: entry('A2') }).why).toEqual([`${F} changes what a confirmation asks the user to agree to`]);
      // Control: a changed text in the NEXT entry, which is no confirmation, stays `self`.
      expect(owed([F], { [F]: entry('A') }, { [F]: entry('A').replace("de: 'T'", "de: 'T2'") }).review).toBe(false);
    });

    it('a confirmation is compared as a whole block by key: a reworded text that stands in an earlier entry owes a review', () => {
      const file = (de: string) => `\t'a.title': {\n\t\tde: 'Alles löschen?',\n\t},\n\t'x.delete_confirm': {\n\t\tde: '${de}',\n\t},`;
      expect(owed([F], { [F]: file('Nur diesen löschen?') }, { [F]: file('Alles löschen?') }).why).toEqual([`${F} changes what a confirmation asks the user to agree to`]);
    });

    it('two confirmations swapping their lines owe a review: no line count goes up', () => {
      const file = (a: string, b: string) => `\t'x.delete_confirm': {\n\t\tde: '${a}',\n\t},\n\t'y.send_confirm': {\n\t\tde: '${b}',\n\t},`;
      expect(owed([F], { [F]: file('Löschen?', 'Senden?') }, { [F]: file('Senden?', 'Löschen?') }).why).toEqual([`${F} changes what a confirmation asks the user to agree to`]);
    });

    it('a blank line or a new indent inside a confirmation counts: inside a template literal the user reads it', () => {
      const base = `\t'x.delete_confirm': {\n\t\tde: 'Löschen?',\n\t\ten: 'Delete?',\n\t},\n\t'y.title': {\n\t\tde: 'T',\n\t},`;
      expect(owed([F], { [F]: base }, { [F]: base.replace("\n\t\ten:", "\n\n\t\ten:") }).review).toBe(true);
      expect(owed([F], { [F]: base }, { [F]: base.replace("\t\ten: 'Delete?'", "\t\t  en: 'Delete?'") }).review).toBe(true);
      // In a template literal: a blank line, a new indent, a line that reads like a comment.
      const tpl = (body: string) => `\t'x_confirm': {\n\t\tde: \`Löschen?\n${body}\n\`,\n\t},`;
      for (const [a, b] of [['Alles.', '\nAlles.'], ['Alles.', '  Alles.'], ['Alles.', '* Alles.'], ['Alles.', '// Alles.']]) {
        expect(owed([F], { [F]: tpl(a) }, { [F]: tpl(b) }).review, b).toBe(true);
      }
      // Control: a changed text in the next entry, which is no confirmation, stays `self`.
      expect(owed([F], { [F]: base }, { [F]: base.replace("de: 'T'", "de: 'T2'") }).review).toBe(false);
    });

    it('a confirmation block keeps what follows a line ending in a brace: a nested value, a template literal, a message format', () => {
      const cases: Array<[string, string]> = [
        [`\t'x_confirm': {\n\t\tde: { short: 'A' },\n\t\ten: 'B',\n\t},`, "en: 'B2',"],
        ["\t'x_confirm': {\n\t\tde: `Löschen ${n}\nund alles darunter?`,\n\t},", 'und alles darunter, auch Geteiltes?`,'],
        [`\t'x_confirm': {\n\t\tde: '{count, plural, one {# Mail}\n\t\t\tother {# Mails}} löschen?',\n\t},`, "other {# Mails}} senden?',"],
      ];
      for (const [file, reworded] of cases) {
        const last = file.split('\n').slice(-2, -1)[0].trim();
        expect(owed([F], { [F]: file }, { [F]: file.replace(last, reworded) }).review, file).toBe(true);
      }
    });

    it('a confirmation block holds its nested entries and a value that starts on the key line', () => {
      const nested = (b: string) => `\t'x_confirm': {\n\t\t'body': { de: '${b}' },\n\t},`;
      expect(owed([F], { [F]: nested('B') }, { [F]: nested('B2') }).review).toBe(true);
      // A nested entry over several lines closes deeper than the confirmation; what follows is still it.
      const deep = (e: string) => `\t'x_confirm': {\n\t\t'body': {\n\t\t\tde: 'B',\n\t\t},\n\t\ten: '${e}',\n\t},`;
      expect(owed([F], { [F]: deep('C') }, { [F]: deep('C2') }).review).toBe(true);
      const onKey = (e: string) => `\t'x_confirm': { de: 'A',\n\t\ten: '${e}' },\n\t'y.title': { de: 'T' },`;
      expect(owed([F], { [F]: onKey('B') }, { [F]: onKey('B2') }).review).toBe(true);
    });

    it('a confirmation block ends at its own closing line or at the next entry at its indent', () => {
      expect([...uxConfirmBlocks(`  'a_confirm': {\n    de: 'A',\n  },\n  'b.title': {\n    de: 'T',\n  },`)]).toEqual([['a_confirm', JSON.stringify(["  'a_confirm': {\n    de: 'A',\n  },"])]]);
      expect([...uxConfirmBlocks(`  'a_confirm': { de: 'A' },\n  'b_confirm': { de: 'B' },\n};\nconst x = 1;`)]).toEqual([
        ['a_confirm', JSON.stringify(["  'a_confirm': { de: 'A' },"])],
        ['b_confirm', JSON.stringify(["  'b_confirm': { de: 'B' },\n};"])],
      ]);
      expect(uxConfirmBlocks(null).size).toBe(0);
    });

    it('a confirmation inside another keeps its own block, and the outer one holds a digest of it', () => {
      const [outer, inner] = JSON.parse(uxConfirmBlocks(`'a_confirm': {\n\t'a_confirm': {\n\t\tde: 'X',\n\t},\n\tde: 'Y',\n},`).get('a_confirm') ?? '[]') as string[];
      expect(inner).toBe(`\t'a_confirm': {\n\t\tde: 'X',\n\t},`);
      expect(outer).toBe(`'a_confirm': {\n\0${createHash('sha256').update(inner ?? '').digest('hex')}\n\tde: 'Y',\n},`);
      const two = (x: string, y: string) => `'a_confirm': {\n\t'b_confirm': {\n\t\tde: '${x}',\n\t},\n\tde: '${y}',\n},`;
      expect(owed([F], { [F]: two('X', 'Y') }, { [F]: two('X2', 'Y') }).review).toBe(true);
      expect(owed([F], { [F]: two('X', 'Y') }, { [F]: two('X', 'Y2') }).review).toBe(true);
      expect(owed([F], { [F]: two('X', 'Y') }, { [F]: two('Y', 'X') }).review).toBe(true);
      // The inner entry moved below the outer one's own line: neither block's lines change, its place does.
      expect(owed([F], { [F]: two('X', 'Y') }, { [F]: `'a_confirm': {\n\tde: 'Y',\n\t'b_confirm': {\n\t\tde: 'X',\n\t},\n},` }).review).toBe(true);
      // Two confirmations holding the same inner key swap places: every line stays, only what each one holds moves.
      const pair = (a: string, b: string) => `export const t = {\n  '${a}': {\n    'confirm': {\n      de: 'Löschen',\n    },\n  },\n  '${b}': {\n    'confirm': {\n      de: 'Archivieren',\n    },\n  },\n};`;
      expect(owed([F], { [F]: pair('delete_confirm', 'archive_confirm') }, { [F]: pair('archive_confirm', 'delete_confirm') }).review).toBe(true);
      // A line of the file that reads like a digest is kept apart from one: it cannot stand in for the entry it names.
      const x = `  'k_confirm': {\n    de: 'Alles löschen',\n  },`;
      const d = `\0${createHash('sha256').update(x).digest('hex')}`;
      const fake = (a: string, z: string) => `'a_confirm': {\n${a}\n  de: 'Y',\n},\n'z': {\n${z}\n},`;
      expect(owed([F], { [F]: fake(d, x) }, { [F]: fake(x, d) }).review).toBe(true);
    });

    it('deeply nested confirmations cost the length of the file, not its length times their depth', () => {
      const f = Array.from({ length: 300 }, (_, i) => `${' '.repeat(i)}'k${i}_confirm': {\n${' '.repeat(i + 1)}de: 'v${i}',`).join('\n');
      let total = 0;
      for (const v of uxConfirmBlocks(f).values()) total += v.length;
      expect(total).toBeLessThan(3 * f.length);
    });

    it('a flat or mixed-indent file still owes a review where a child entry cuts the block: the line count is read too', () => {
      const flat = (b: string) => `'x_confirm': {\n'title': { de: 'A' },\n'body': { de: '${b}' },\n},`;
      expect(owed([F], { [F]: flat('B') }, { [F]: flat('B2') }).review).toBe(true);
      const mixed = (b: string) => `    'x_confirm': {\n\t\t'title': { de: 'A' },\n\t\tde: '${b}',\n    },`;
      expect(owed([F], { [F]: mixed('B') }, { [F]: mixed('B2') }).review).toBe(true);
    });

    it('a placeholder reason is refused through the reason path: a trailing period, dots, ellipses', () => {
      for (const v of ['not user-facing — none.', 'not user-facing — ...', 'not user-facing — ………', 'not user-facing — . . .', 'self — way out: n/a.']) {
        expect(uxErrors(v, { line: true, review: false, why: [] }, 'private')[0], v).toMatch(/names no (reason|way out)/);
      }
    });

    it('the review number may be typed with a non-breaking space', () => {
      expect(uxErrors('reviewed\u00a0U-001', { line: true, review: true, why: ['x'] }, 'public')).toEqual([]);
    });

    it('one reason per file: a line that is both a refusal and a new key is named once', () => {
      expect(added("'a.refused': { de: 'Blocked: ask the owner' },").why).toEqual([`${F} adds a refusal`]);
    });

    it('a key named for a contained state is a new user text', () => {
      expect(added("'chat.contained_note': { de: 'x' },").why).toEqual([`${F} adds a user text that says what to do next`]);
    });

    it('a changed line AFTER a confirmation entry closes is not the confirmation', () => {
      const file = (v: string) => `\t'x.delete_confirm': {\n\t\tde: 'A',\n\t},\nconst label = '${v}';`;
      expect(owed([F], { [F]: file('a') }, { [F]: file('b') }).review).toBe(false);
    });

    it('a reason or way out needs three characters, a separator, and no placeholder', () => {
      const L = { line: true, review: false, why: [] };
      for (const v of ['not user-facing — ab', 'not user-facing CI only', 'not user-facing — lgtm']) expect(uxErrors(v, L, 'private')[0], v).toContain('names no reason');
      expect(uxErrors('self — way out: ab', L, 'private')[0]).toContain('names no way out');
      expect(uxErrors('not user-facing — see lynox-plans/ux/a.md', L, 'public')[0]).toContain('private place');
    });

    it('a changed CONFIRMATION text owes a review: its wording is the consent (ux)', () => {
      const r = owed([F], { [F]: "'memory.delete_confirm': { de: 'Löschen?', en: 'Delete?' }," }, { [F]: "'memory.delete_confirm': { de: 'Löschen? Abgeleitetes bleibt.', en: 'Delete? Derived stays.' }," });
      expect(r).toEqual({ line: true, review: true, why: [`${F} changes what a confirmation asks the user to agree to`] });
      // Control: the same change under a key that is not a confirmation stays `self`.
      expect(owed([F], { [F]: "'memory.delete_error': { de: 'A' }," }, { [F]: "'memory.delete_error': { de: 'B' }," }).review).toBe(false);
    });

    it('a new i18n key is new by its KEY: the same key under a quote of the other kind is still the old one', () => {
      expect(owed([F], { [F]: "\"a.refused\": { de: 'Alt' }," }, { [F]: "'a.refused': { de: 'Neu' }," }).review).toBe(false);
      expect(owed([F], { [F]: "'b.refused': { de: 'Alt' }," }, { [F]: "'b.refused': { de: 'Alt' },\n'c.refused': { de: 'Neu' }," }).review).toBe(true);
    });

    it('a reworded refusal and a halt label DO owe a review: cutting them lost real locks (ux, measured)', () => {
      const before = "return 'Blocked: this write needs the owner. Ask them.';";
      expect(owed([F], { [F]: before }, { [F]: "return 'Blocked: this write needs the owner. Ask them first, then retry.';" }).review).toBe(true);
      expect(added("'tasks.run_halted': { de: 'Angehalten', en: 'Halted' },").review).toBe(true);
    });
  });

  describe('when it cannot read, it owes a review', () => {
    it('no base, no head, a commit or file it cannot open, the script at the base unreadable', () => {
      const read = reader({ [B]: { [UX_SELF_PATH]: SELF } });
      const cases: Array<[ReturnType<typeof uxOwed>, string]> = [
        [uxOwed({ files: [F], base: '', head: H, read }), '--base'],
        [uxOwed({ files: [F], base: B, head: '', read }), '--head'],
        [uxOwed({ files: [F], base: B, head: H, read }), 'cannot read'],
        [uxOwed({ files: [F], base: B, head: H, read: reader({}) }), UX_SELF_PATH],
      ];
      for (const [r, says] of cases) {
        expect(r.review).toBe(true);
        expect(r.why[0]).toContain(says);
      }
    });

    it('a path at NEITHER end, and a path git printed quoted', () => {
      expect(owed(['src/core/gone.ts'], {}, {}).why[0]).toContain('exists at neither the merge base nor the head');
      expect(owed(['"src/core/odd\\"name.ts"'], {}, {}).why[0]).toContain('printed quoted');
    });
  });

  describe('what the line must say', () => {
    const LINE = { line: true, review: false, why: [] };
    const REVIEW = { line: true, review: true, why: ['src/core/x.ts adds a refusal'] };
    const NONE = { line: false, review: false, why: [] };

    it('absent: names what is owed, and why', () => {
      expect(uxErrors(undefined, NONE, 'public')).toEqual([]);
      expect(uxErrors(undefined, LINE, 'public')[0]).toContain('`ux: self — way out: <what the user can still do>`');
      const e = uxErrors(undefined, REVIEW, 'public').join(' ');
      expect(e).toContain('owes a ux REVIEW (src/core/x.ts adds a refusal)');
      expect(e).toContain('`ux: reviewed U-<number>`');
    });

    it('caps the reasons at three and counts the rest', () => {
      const e = uxErrors(undefined, { line: true, review: true, why: ['a1', 'a2', 'a3', 'a4', 'a5'] }, 'public')[0];
      expect(e).toContain('a1; a2; a3; and 2 more');
      expect(e).not.toContain('a4');
      expect(uxErrors(undefined, { line: true, review: true, why: ['a1', 'a2', 'a3', 'a4'] }, 'public')[0]).toContain('and 1 more');
    });

    it.each(['reviewed U-001', 'reviewed U-1234'])('`%s` answers everything', (v) => {
      expect(uxErrors(v, REVIEW, 'public')).toEqual([]);
      expect(uxErrors(v, LINE, 'public')).toEqual([]);
    });

    it.each(['reviewed U-01', 'reviewed U-ABC', 'reviewed 2026-10-27', 'reviewed', 'reviewed U-001 and more', 'U-001', 'Reviewed U-042', 'reviewed u-042', 'reviewed  U-042'])('`%s` is not a review number', (v) => {
      expect(uxErrors(v, REVIEW, 'public')[0]).toContain('does not answer it');
    });

    it.each([
      'not user-facing — operator log line', 'not user-facing - a test helper', 'Not user-facing: CI only',
      'not user-facing -- build script', 'not user-facing because operator log line',
      'self — way out: open a new chat with the instruction carried over', 'self: Ausweg: der Owner gibt frei',
      'Self - way out: ask the owner from the same screen',
    ])('takes `%s` when no review is owed, and not when one is', (v) => {
      expect(uxErrors(v, LINE, 'public')).toEqual([]);
      expect(uxErrors(v, REVIEW, 'public')[0]).toContain('does not answer it');
    });

    it.each(['not user-facing', 'not user-facing —', 'not user-facing — <reason>', 'not user-facing — n/a', 'not user-facing — ok', 'not user-facing because', 'not user facing', 'not-user-facing', 'Not User Facing'])(
      '`%s` names no reason', (v) => {
        expect(uxErrors(v, LINE, 'private')[0]).toContain('names no reason');
      });

    it.each(['self', 'self —', 'self — way out:', 'self — way out: <what the user can still do>', 'self — way out: n/a', 'self — fine', 'self — Ausweg: ok'])(
      '`%s` names no way out', (v) => {
        expect(uxErrors(v, LINE, 'private')[0]).toContain('names no way out');
      });

    it.each(['', '<decision ref>', 'none', 'N/A', 'tbd', 'lgtm', 'nope', 'not applicable', 'looked at it', 'selfish', 'none.', '...'])('`%s` is not an answer', (v) => {
      expect(uxErrors(v, LINE, 'private')[0]).toContain('is not an answer');
    });

    it.each([
      'not user-facing — see docs/internal/ux/a.md',
      'not user-facing — ~/lynox-plans/x',
      'not user-facing — see ~/notes/decisions.md',
      'not user-facing — /home/someone/x',
      'not user-facing — /var/home/someone/x',
      'not user-facing — /Users/r/x',
      'not user-facing — pro/docs/x',
      'not user-facing — touches pro/packages/managed only',
      'not user-facing — described in pro/docs',
      'not user-facing — see pro/scripts',
      'not user-facing — the lynox-pro sync',
      'self — way out: see docs/internal/ux/flow.md',
    ])('a PUBLIC record names no private place: `%s`', (v) => {
      expect(uxErrors(v, LINE, 'public')[0]).toContain('private place');
      expect(uxErrors(v, LINE, 'unknown')[0]).toContain('private place');
      expect(uxErrors(v, LINE, 'private')[0] ?? '').not.toContain('private place');
    });

    it.each([
      'not user-facing — writes to ~/.lynox/config',
      'not user-facing — fetches https://example.com/home/x',
      'not user-facing — reproduces the repro/docs layout',
    ])('a PUBLIC reason that only LOOKS like a private place passes: `%s`', (v) => {
      expect(uxErrors(v, LINE, 'public')).toEqual([]);
    });

    it('evaluate reads the line through the record, and notes why a review is owed', () => {
      expect(evaluate({ body: record({ ux: 'reviewed U-001' }), head: HEAD, files: CODE, ux: REVIEW, visibility: 'public' }).ok).toBe(true);
      expect(evaluate({ body: record({ ux: 'tbd' }), head: HEAD, files: CODE, ux: NONE, visibility: 'public' }).ok).toBe(false);
      const v = evaluate({ body: record({ ux: 'reviewed U-001' }), head: HEAD, files: CODE, ux: REVIEW, visibility: 'public' });
      expect(v.notes).toContain('ux review owed: src/core/x.ts adds a refusal');
    });

    it('a PR with no record learns about `ux:` in the same round', () => {
      const v = evaluate({ body: 'no record here', head: HEAD, files: CODE, visibility: 'public' });
      expect(v.ok).toBe(false);
      expect(v.errors.join('\n')).toContain('`ux:` on any code change');
    });

    it('the shipped script carries the mark its own transition looks for', () => {
      // Every other test builds the base script FROM the constant, so a mark that drifted from the
      // declaration would pass them all — and in CI every PR would read as predating the line.
      const shipped = readFileSync(fileURLToPath(new URL('../scripts/gate-record.mjs', import.meta.url)), 'utf8');
      expect(shipped.split('\n').some((l) => l.startsWith(UX_LINE_MARK))).toBe(true);
    });
  });

  describe('the CLI judges it from git, at the merge base and the head', () => {
    const script = fileURLToPath(new URL('../scripts/gate-record.mjs', import.meta.url));
    function repo(baseSelf: string) {
      const dir = mkdtempSync(join(tmpdir(), 'gr-ux-'));
      const g = (...a: string[]) => {
        const r = spawnSync('git', a, { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
        if (r.status !== 0) throw new Error(r.stderr);
        return r.stdout.trim();
      };
      g('init', '-q');
      g('config', 'user.email', 't@example.invalid');
      g('config', 'user.name', 't');
      g('config', 'commit.gpgsign', 'false');
      mkdirSync(join(dir, 'scripts'));
      mkdirSync(join(dir, 'src'));
      writeFileSync(join(dir, 'scripts/gate-record.mjs'), baseSelf);
      writeFileSync(join(dir, 'src/x.ts'), 'a\n');
      g('add', '-A');
      g('commit', '-q', '-m', 'base');
      const base = g('rev-parse', 'HEAD');
      writeFileSync(join(dir, 'src/x.ts'), "a\nreturn refuse('no');\n");
      g('commit', '-q', '-am', 'head');
      const head = g('rev-parse', 'HEAD');
      return { dir, base, head, g };
    }
    function run(r: { dir: string; base: string; head: string }, ux: string | undefined, opts: { base?: boolean; cwd?: string } = {}) {
      const bodyFile = join(r.dir, 'body.txt');
      const files = join(r.dir, 'files.txt');
      writeFileSync(bodyFile, JSON.stringify({ pull_request: { title: 'Fix the thing', body: (record({ head: r.head.slice(0, 12), ...(ux ? { ux } : {}) })) } }));
      writeFileSync(files, 'src/x.ts\n');
      const env = { ...process.env };
      delete env.REPO_PRIVATE;
      delete env.GITHUB_REPOSITORY;
      const args = [script, '--event-file', bodyFile, '--head', r.head, '--files-file', files, '--repo-visibility', 'public'];
      if (opts.base !== false) args.push('--base', r.base);
      return spawnSync(process.execPath, args, { cwd: opts.cwd ?? r.dir, encoding: 'utf8', env });
    }
    const cleanup = (r: { dir: string }) => rmSync(r.dir, { recursive: true, force: true });

    it('NEW base: an added refusal owes a review; `self` is refused, the number passes', () => {
      const r = repo(`// script\n${UX_LINE_MARK}{ files }) {}\n`);
      try {
        const red = run(r, undefined);
        expect(red.status, red.stdout).toBe(1);
        expect(red.stdout).toContain('src/x.ts adds a refusal');
        expect(run(r, 'self — way out: ask the owner').status).toBe(1);
        const green = run(r, 'reviewed U-001');
        expect(green.status, green.stdout).toBe(0);
      } finally { cleanup(r); }
    });

    it('OLD base: the same change is green without the line', () => {
      const r = repo('// no ux line here\n');
      try {
        const ok = run(r, undefined);
        expect(ok.status, ok.stdout).toBe(0);
        expect(ok.stdout).toContain('predates the `ux:` line');
      } finally { cleanup(r); }
    });

    it('no `--base`: a review is owed, unjudged', () => {
      const r = repo('// no ux line here\n');
      try {
        const red = run(r, 'not user-facing — CLI fixture', { base: false });
        expect(red.status, red.stdout).toBe(1);
        expect(red.stdout).toContain('without `--base`');
      } finally { cleanup(r); }
    });

    it('run from a SUBDIRECTORY it still finds the files', () => {
      const r = repo(`// script\n${UX_LINE_MARK}{ files }) {}\n`);
      try {
        const red = run(r, undefined, { cwd: join(r.dir, 'src') });
        expect(red.status, red.stdout).toBe(1);
        expect(red.stdout).toContain('src/x.ts adds a refusal');
        expect(red.stdout).not.toContain('predates the `ux:` line');
      } finally { cleanup(r); }
    });

    it('a file the head DELETES is read as absent, not as unreadable', () => {
      const r = repo(`// script\n${UX_LINE_MARK}{ files }) {}\n`);
      try {
        r.g('rm', '-q', 'src/x.ts');
        r.g('commit', '-q', '-m', 'drop');
        const ok = run({ ...r, head: r.g('rev-parse', 'HEAD') }, 'not user-facing — fixture');
        expect(ok.status, ok.stdout).toBe(0);
      } finally { cleanup(r); }
    });

    it('a head the clone does not have is refused before the read; a blob missing from a commit that exists is "cannot read"', () => {
      const r = repo(`// script\n${UX_LINE_MARK}{ files }) {}\n`);
      try {
        // A head the clone lacks no longer reaches the read: `wrongRunErrors` refuses it first, and
        // louder (exit 2 rather than 1). The read's own "cannot read" stays for the blob below.
        const gone = run({ ...r, head: 'f'.repeat(40) }, 'not user-facing — fixture');
        expect(gone.status, gone.stdout).toBe(2);
        expect(gone.stdout).toContain(`--head ${'f'.repeat(40)}\` is not a commit in this checkout`);
        // The head blob of a change WITHOUT any signal: read as "absent", it would pass.
        writeFileSync(join(r.dir, 'src/x.ts'), 'a\nplain\n');
        r.g('commit', '-q', '-am', 'plain');
        const plain = r.g('rev-parse', 'HEAD');
        const blob = r.g('rev-parse', `${plain}:src/x.ts`);
        rmSync(join(r.dir, '.git/objects', blob.slice(0, 2), blob.slice(2)));
        const lost = run({ ...r, head: plain }, 'not user-facing — fixture');
        expect(lost.status, lost.stdout).toBe(1);
        expect(lost.stdout).toContain('cannot read src/x.ts');
      } finally { cleanup(r); }
    });
  });
});

describe('gate-record — a name git still quotes opens no gate', () => {
  it('a C-quoted name owes security and legal, and is not documentation', () => {
    const quoted = '"src/odd\\"name.ts"';
    expect(isQuotedPath(quoted)).toBe(true);
    const g = requiredGates([quoted]) as Set<string>;
    expect([...g].sort()).toEqual(['code-review', 'delta', 'legal', 'security']);
    // Control: the same name unquoted under no path rule owes neither.
    const plain = requiredGates(['src/oddname.ts']) as Set<string>;
    expect(plain.has('security') || plain.has('legal')).toBe(false);
  });

  it('a quoted name ending in .md is not waved through as documentation', () => {
    expect(requiredGates(['"docs/odd\\"name.md"'])).not.toBeNull();
  });
});

describe('gate-record — `delta:` names the range its round covered', () => {
  const H = HEAD;
  const B = 'b'.repeat(40);
  const A = 'a'.repeat(40);
  const T = 'c'.repeat(40);
  /** A fake graph: `A → B → … → head`, everything readable unless a test says otherwise. */
  function graph(over: Partial<Record<'shallow' | 'full' | 'isAncestor' | 'firstParents' | 'cleanMerge', unknown>> = {}) {
    return {
      shallow: () => false,
      full: (r: string) => (r.length === 40 ? r : [A, B, H].find((x) => x.startsWith(r)) ?? (() => { throw new Error(`unknown ${r}`); })()),
      isAncestor: () => true,
      firstParents: () => [],
      cleanMerge: () => true,
      ...over,
    };
  }
  const errs = (from: string, to: string, g = graph(), head: string = H, tip: string = T) => deltaRangeErrors({ from, to, head, tip, git: g });

  it('a range that ends at the head passes; its form is `clean on <from>..<to>`', () => {
    expect(errs(A, H)).toEqual([]);
    expect(DELTA_RANGE.exec('clean on e91555e4..35644af2')?.slice(1)).toEqual(['e91555e4', '35644af2']);
    for (const v of ['clean', 'clean on e91555e4', 'clean on E91555E4..35644AF2', 'clean on e9155..35644af2', 'clean on e91555e4...35644af2', 'clean  on e91555e4..35644af2', 'not clean on e91555e4..35644af2', 'clean on e91555e4..35644af2 mostly']) {
      expect(DELTA_RANGE.test(v), v).toBe(false);
    }
  });

  it('a range error on the filed form quotes the line as written and asks for the same word', () => {
    expect(deltaRangeErrors({ from: A, to: A, head: H, tip: T, git: graph(), word: 'filed privately' })[0])
      .toContain(`\`delta: filed privately on ${A}..${A}\` is an empty range`);
    expect(errs(A, A)[0]).toContain(`\`delta: clean on ${A}..${A}\` is an empty range`);
  });

  it('a last round whose findings were all filed reads `filed privately on <from>..<to>`, with no count', () => {
    expect(DELTA_RANGE.exec('filed privately on e91555e4..35644af2')?.slice(1)).toEqual(['e91555e4', '35644af2']);
    for (const v of ['filed on e91555e4..35644af2', 'filed privately', 'filed privately on e91555e4..35644af2 (filed: 2)',
      'filed: 2 on e91555e4..35644af2', 'filed publicly on e91555e4..35644af2', 'filed later on e91555e4..35644af2', 'Filed privately on e91555e4..35644af2', 'filed  privately on e91555e4..35644af2',
      'findings filed privately on e91555e4..35644af2', 'clean on e91555e4..35644af2 (filed: 2)', 'filed privately or clean on e91555e4..35644af2']) {
      expect(DELTA_RANGE.test(v), v).toBe(false);
    }
  });

  it('what it cannot read it refuses: no head, no tip, a shallow checkout, a commit it lacks, a git error', () => {
    expect(errs(A, H, graph(), '')[0]).toContain('no `--head`');
    expect(errs(A, H, graph(), H, '')[0]).toContain('no `--base-tip`');
    expect(errs(A, H, graph({ shallow: () => true }))[0]).toContain('shallow');
    expect(errs(A, H, graph({ full: (r: string) => { if (r === H) throw new Error('gone'); return r; } }))[0]).toContain('the head is not a commit this checkout has');
    expect(errs(A, B, graph({ firstParents: () => [{ sha: H, parents: [B, T] }], isAncestor: (a: string) => { if (a === T) throw new Error('boom'); return true; } }))[0]).toContain('could not read the merge');
    // After a rebase the old commits are gone; the refusal says what to do next.
    expect(errs('deadbee', H)[2]).toContain('After a rebase or a force-push');
    expect(errs('deadbee', H)[0]).toContain('`deadbee` is not a commit this checkout has');
    expect(errs(A, 'deadbee')[0]).toContain('`deadbee` is not a commit this checkout has');
    expect(errs(A, H, graph({ isAncestor: () => { throw new Error('boom'); } }))[0]).toContain('could not relate');
    expect(errs(A, B, graph({ firstParents: () => { throw new Error('boom'); } }))[0]).toContain('could not walk');
    expect(errs(A, B, graph({ firstParents: () => [{ sha: H, parents: [B, T] }], cleanMerge: () => { throw new Error('boom'); } }))[0]).toContain('could not read the merge');
    for (const e of [errs(A, H, graph(), ''), errs(A, H, graph({ shallow: () => true }))]) expect(e[1]).toContain('not a covered one');
  });

  it('a walk that breaks, or never reaches `<to>`, cannot be checked', () => {
    expect(errs(A, B, graph({ firstParents: () => [{ sha: A, parents: [B, T] }] }))[0]).toContain('broke at');
    // `<to>` reached only through a second parent: the first-parent walk ends elsewhere.
    expect(errs(A, B, graph({ firstParents: () => [{ sha: H, parents: [A, T] }] }))[0]).toContain('does not reach');
  });

  it('an octopus merge after the range is refused', () => {
    expect(errs(A, B, graph({ firstParents: () => [{ sha: H, parents: [B, T, A] }] }))[0]).toContain('merges 2 branches at once');
  });

  describe('a rewritten branch: `(rewrite)`', () => {
    const rw = (from: string, to: string, g = graph(), head: string = H, word = 'clean') =>
      deltaRangeErrors({ from, to, head, tip: T, git: g, word, rewrite: true });

    it('an old head this checkout lacks passes, where the plain range refuses it', () => {
      expect(rw('deadbee', H)).toEqual([]);
      expect(errs('deadbee', H)[0]).toContain('`deadbee` is not a commit this checkout has');
    });

    it('an old head this checkout has but that is no ancestor passes, where the plain range refuses it', () => {
      const g = graph({ isAncestor: (a: string) => a !== A });
      expect(rw(A, H, g)).toEqual([]);
      expect(errs(A, H, g)[0]).toContain('is not an ancestor of');
    });

    it('an old head that IS an ancestor is refused: nothing was rewritten, drop the suffix', () => {
      const e = rw(A, H);
      expect(e).toHaveLength(1);
      expect(e[0]).toContain(`\`delta: clean on ${A}..${H} (rewrite)\`: \`${A}\` is in this head's history, so nothing was rewritten`);
      expect(e[0]).toContain(`write \`delta: clean on ${A}..${H}\``);
      expect(rw(A, H, graph(), H, 'filed privately')[0]).toContain(`write \`delta: filed privately on ${A}..${H}\``);
    });

    it('a start that is no ancestor of `<to>` but is in the head\'s history is refused too', () => {
      // `<to>` = B, then a base merge H; `<from>` = H itself, or anything only the merge brought in.
      const g = graph({ isAncestor: (a: string, b: string) => !(a === H && b === B) && !(a === A && b === B), firstParents: () => [{ sha: H, parents: [B, T] }] });
      expect(rw(H, B, g)[0]).toContain("is in this head's history, so nothing was rewritten");
      expect(rw(A, B, g)[0]).toContain("is in this head's history, so nothing was rewritten");
      // The same start outside the head's history passes.
      const out = graph({ isAncestor: (a: string) => a !== A, firstParents: () => [{ sha: H, parents: [B, T] }] });
      expect(rw(A, B, out)).toEqual([]);
    });

    it('an empty range and an unrelatable start are refused as before', () => {
      expect(rw(A, A)[0]).toContain(`\`delta: clean on ${A}..${A} (rewrite)\` is an empty range`);
      expect(rw(A, H, graph({ isAncestor: () => { throw new Error('boom'); } }))[0]).toContain(`could not relate \`${A}\` and the head`);
      expect(errs(A, H, graph({ isAncestor: () => { throw new Error('boom'); } }))[0]).toContain(`could not relate \`${A}\` and \`${H}\``);
    });

    it('a start in the history of a `<to>` off the head gets the end-of-range refusal, not "nothing was rewritten"', () => {
      // A is an ancestor of B, but neither A nor B is in the head's history.
      const g = graph({ isAncestor: (a: string, b: string) => b !== H });
      const e = rw(A, B, g);
      expect(e).toHaveLength(1);
      expect(e[0]).toContain("ends at a commit that is not in this head's history");
      expect(e[0]).not.toContain('nothing was rewritten');
    });

    it('the end of the range is still computed: a missing `<to>`, a `<to>` off the head, a commit after it', () => {
      expect(rw('deadbee', 'feedbee')[0]).toContain('`feedbee` is not a commit this checkout has');
      expect(rw('deadbee', B, graph({ isAncestor: (a: string) => a !== B }))[0]).toContain("ends at a commit that is not in this head's history");
      expect(rw('deadbee', B, graph({ firstParents: () => [{ sha: H, parents: [B] }] }))[0]).toContain('comes after the delta range and changes this branch');
      // What it cannot read it still refuses.
      expect(rw('deadbee', H, graph({ shallow: () => true }))[0]).toContain('shallow');
      expect(rw('deadbee', H, graph(), '')[0]).toContain('no `--head`');
    });

    const body = (delta: string) => record({ ux: 'reviewed U-001', delta });
    const ev = (delta: string, check: (f: string, t: string, w?: string, r?: boolean) => string[]) =>
      evaluate({ body: body(delta), head: HEAD, files: CODE, ux: { line: true, review: false, why: [] }, delta: { predates: false, check } });

    it('evaluate reads the suffix, hands `rewrite` to the check, and prints a notice only on a passing rewrite', () => {
      const seen: unknown[][] = [];
      const pass = (f: string, t: string, w?: string, r?: boolean) => { seen.push([f, t, w, r]); return []; };
      const ok = ev('clean on e91555e4..abc1234d (rewrite)', pass);
      expect(ok.ok, (ok.errors ?? []).join('\n')).toBe(true);
      expect(ok.notices).toEqual([DELTA_REWRITE_NOTICE]);
      const filed = ev('filed privately on e91555e4..abc1234d (rewrite)', pass);
      expect(filed.notices).toEqual([DELTA_REWRITE_NOTICE]);
      const plain = ev('clean on e91555e4..abc1234d', pass);
      expect(plain.ok).toBe(true);
      expect(plain.notices).toBeUndefined();
      expect(seen).toEqual([
        ['e91555e4', 'abc1234d', 'clean', true],
        ['e91555e4', 'abc1234d', 'filed privately', true],
        ['e91555e4', 'abc1234d', 'clean', false],
      ]);
      const red = ev('clean on e91555e4..abc1234d (rewrite)', () => ['nope']);
      expect(red.ok).toBe(false);
      expect(red.errors).toContain('nope');
      expect(red.notices).toBeUndefined();
    });

    it('only the exact suffix counts; every other spelling is the old form error', () => {
      for (const v of ['clean on e91555e4..abc1234d (Rewrite)', 'clean on e91555e4..abc1234d  (rewrite)', 'clean on e91555e4..abc1234d(rewrite)',
        'clean on e91555e4..abc1234d (rewritten)', 'clean (rewrite)', 'clean on e91555e4..abc1234d (rewrite) (rewrite)',
        'clean on e91555e4..abc1234d [rewrite]', '(rewrite)']) {
        const r = ev(v, () => []);
        expect(r.ok, v).toBe(false);
        expect(r.errors?.join('\n'), v).toContain('must read `clean on <from>..<to>`');
      }
    });

    it('the form error without the suffix is unchanged: it does not mention it', () => {
      expect(ev('clean', () => []).errors?.join('\n')).not.toContain('rewrite');
      expect(DELTA_REWRITE_SUFFIX).toBe(' (rewrite)');
    });

    it('a passing rewrite range on a record that fails elsewhere prints no notice', () => {
      // Fails inside the record: `ux:` missing.
      const inRecord = evaluate({ body: record({ delta: 'clean on e91555e4..abc1234d (rewrite)' }), head: HEAD, files: CODE, ux: { line: true, review: false, why: [] }, delta: { predates: false, check: () => [] } });
      expect(inRecord.ok).toBe(false);
      expect(inRecord.notices).toBeUndefined();
      // Fails in the public-repo pass after the record: the title names a register row.
      const ok = { body: body('clean on e91555e4..abc1234d (rewrite)'), head: HEAD, files: CODE, ux: { line: true, review: false, why: [] }, delta: { predates: false, check: () => [] } };
      expect(evaluate(ok).notices).toEqual([DELTA_REWRITE_NOTICE]);
      const titled = evaluate({ ...ok, title: `Fix ${['DEF', 'example-row'].join('-')} the thing`, visibility: 'public' });
      expect(titled.ok).toBe(false);
      expect(titled.notices).toBeUndefined();
    });
  });

  it('evaluate holds a branch under the rule to the range, and hands the range to the check', () => {
    const seen: string[][] = [];
    const strict = { predates: false, check: (f: string, t: string, w?: string) => { seen.push(w === 'clean' ? [f, t] : [f, t, String(w)]); return []; } };
    const bare = evaluate({ body: record({ ux: 'reviewed U-001' }), head: HEAD, files: CODE, ux: { line: true, review: false, why: [] }, delta: strict });
    expect(bare.ok).toBe(false);
    expect(bare.errors.join('\n')).toContain('must read `clean on <from>..<to>`');
    const ranged = evaluate({ body: record({ ux: 'reviewed U-001', delta: 'clean on e91555e4..abc1234d' }), head: HEAD, files: CODE, ux: { line: true, review: false, why: [] }, delta: strict });
    expect(ranged.errors ?? []).toEqual([]);
    expect(seen).toEqual([['e91555e4', 'abc1234d']]);
    const filed = evaluate({ body: record({ ux: 'reviewed U-001', delta: 'filed privately on e91555e4..abc1234d' }), head: HEAD, files: CODE, ux: { line: true, review: false, why: [] }, delta: strict });
    expect(filed.errors ?? []).toEqual([]);
    expect(seen).toEqual([['e91555e4', 'abc1234d'], ['e91555e4', 'abc1234d', 'filed privately']]);
    const refused = evaluate({ body: record({ ux: 'reviewed U-001', delta: 'clean on e91555e4..abc1234d' }), head: HEAD, files: CODE, ux: { line: true, review: false, why: [] }, delta: { predates: false, check: () => ['nope'] } });
    expect(refused.errors).toContain('nope');
  });

  it('a branch whose merge base predates the range keeps the bare `clean`, and is told so', () => {
    const old = evaluate({ body: record({ ux: 'reviewed U-001' }), head: HEAD, files: CODE, ux: { line: true, review: false, why: [] }, delta: { predates: true, check: () => ['never asked'] } });
    expect(old.ok, (old.errors ?? []).join('\n')).toBe(true);
    expect(old.notes).toContain('delta: the bare `clean` still counts — this branch\'s merge base predates the range; rebasing onto main brings it under the rule');
    // Unclean is still unclean under the old form.
    const dirty = evaluate({ body: record({ ux: 'reviewed U-001', delta: 'dirty' }), head: HEAD, files: CODE, ux: { line: true, review: false, why: [] }, delta: { predates: true, check: () => [] } });
    expect(dirty.errors?.join('\n')).toContain('must be `clean`');
  });

  it('the transition reads this script at the merge base', () => {
    const read = (text: string | null) => () => text;
    expect(deltaPredates({ base: 'x', read: read('// old\n') })).toBe(true);
    expect(deltaPredates({ base: 'x', read: read(null) })).toBe(true);
    expect(deltaPredates({ base: 'x', read: read(`${DELTA_LINE_MARK}{}`) })).toBe(false);
    expect(deltaPredates({ base: '', read: read('// old\n') })).toBe(false);
    expect(deltaPredates({ base: 'x', read: () => { throw new Error('gone'); } })).toBe(false);
  });

  it('the shipped script carries the mark, so the transition ends when this merges', () => {
    const shipped = readFileSync(fileURLToPath(new URL('../scripts/gate-record.mjs', import.meta.url)), 'utf8');
    expect(shipped.split('\n').some((l) => l.startsWith(DELTA_LINE_MARK))).toBe(true);
  });

  describe('against a real git repo', () => {
    const script = fileURLToPath(new URL('../scripts/gate-record.mjs', import.meta.url));
    function repo(self = `// script\n${UX_LINE_MARK}{}\n${DELTA_LINE_MARK}{}\n`, opts: { conflict?: boolean } = {}) {
      const dir = mkdtempSync(join(tmpdir(), 'gr-delta-'));
      const g = (...a: string[]) => {
        const r = spawnSync('git', a, { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
        if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`);
        return r.stdout.trim();
      };
      const put = (p: string, text: string) => { writeFileSync(join(dir, p), text); g('add', '-A'); };
      g('init', '-q', '-b', 'main');
      g('config', 'user.email', 't@example.invalid');
      g('config', 'user.name', 't');
      g('config', 'commit.gpgsign', 'false');
      mkdirSync(join(dir, 'scripts'));
      mkdirSync(join(dir, 'src'));
      put('scripts/gate-record.mjs', self);
      put('src/x.ts', 'a\n');
      put('src/y.ts', 'y\n');
      g('commit', '-q', '-m', 'm0');
      const m0 = g('rev-parse', 'HEAD');
      g('checkout', '-q', '-b', 'pr');
      put('src/x.ts', 'a\nb\n');
      g('commit', '-q', '-m', 'b1');
      const b1 = g('rev-parse', 'HEAD');
      put('src/x.ts', 'a\nb\nc\n');
      g('commit', '-q', '-m', 'b2');
      const b2 = g('rev-parse', 'HEAD');
      g('checkout', '-q', 'main');
      put('src/y.ts', 'y\ny2\n');
      // With `conflict`, main also writes where the branch wrote: no merge of the two is git's own.
      if (opts.conflict) put('src/x.ts', 'a\nMAIN\n');
      g('commit', '-q', '-m', 'm1');
      const tip = g('rev-parse', 'HEAD');
      g('checkout', '-q', '-b', 'other', m0);
      put('src/z.ts', 'z\n');
      g('commit', '-q', '-m', 'other');
      /** A new branch at `b2`, shaped by `then`, returning its head. */
      const from = (name: string, then: () => void) => { g('checkout', '-q', '-b', name, b2); then(); return g('rev-parse', 'HEAD'); };
      return { dir, g, put, m0, b1, b2, tip, from };
    }
    type R = ReturnType<typeof repo>;
    function run(r: R, head: string, delta: string, opts: { cwd?: string } = {}) {
      const ev = join(r.dir, '..', `${r.dir.split('/').pop()}-event.json`);
      const files = join(r.dir, '..', `${r.dir.split('/').pop()}-files.txt`);
      writeFileSync(ev, JSON.stringify({ pull_request: { title: 'Fix the thing', body: record({ head: head.slice(0, 12), delta, ux: 'not user-facing — fixture' }) } }));
      writeFileSync(files, 'src/x.ts\n');
      const env = { ...process.env };
      delete env.REPO_PRIVATE;
      delete env.GITHUB_REPOSITORY;
      const base = r.g('merge-base', r.tip, head);
      const out = spawnSync(process.execPath, [script, '--event-file', ev, '--head', head, '--base', base, '--base-tip', r.tip, '--files-file', files, '--repo-visibility', 'public'], { cwd: opts.cwd ?? r.dir, encoding: 'utf8', env });
      rmSync(ev, { force: true });
      rmSync(files, { force: true });
      return out;
    }
    const range = (a: string, b: string) => `clean on ${a.slice(0, 10)}..${b.slice(0, 10)}`;
    const cleanup = (r: { dir: string }) => rmSync(r.dir, { recursive: true, force: true });

    it('a range ending at the head passes; the bare `clean` does not', () => {
      const r = repo();
      try {
        const ok = run(r, r.b2, range(r.b1, r.b2));
        expect(ok.status, ok.stdout).toBe(0);
        const bare = run(r, r.b2, 'clean');
        expect(bare.status, bare.stdout).toBe(1);
        expect(bare.stdout).toContain('must read `clean on <from>..<to>`');
      } finally { cleanup(r); }
    });

    it('a rewritten branch passes with `(rewrite)` and prints a notice; without it, it is refused', () => {
      const r = repo();
      try {
        // The rewrite: the same two commits again from the fork point, the text of the first changed.
        const head = (() => {
          r.g('checkout', '-q', '-b', 'rewritten', r.m0);
          r.put('src/x.ts', 'a\nB\n');
          r.g('commit', '-q', '-m', 'b1');
          r.put('src/x.ts', 'a\nB\nc\n');
          r.g('commit', '-q', '-m', 'b2');
          return r.g('rev-parse', 'HEAD');
        })();
        // The old head is in this checkout (the author's backup branch) and no ancestor of the new.
        const kept = run(r, head, `${range(r.b2, head)} (rewrite)`);
        expect(kept.status, kept.stdout).toBe(0);
        expect(kept.stdout).toContain(`::notice::gate-record: ${commandText(DELTA_REWRITE_NOTICE)}`);
        // The old head was never pushed: CI does not have it at all.
        const absent = run(r, head, `clean on ${'f'.repeat(12)}..${head.slice(0, 10)} (rewrite)`);
        expect(absent.status, absent.stdout).toBe(0);
        expect(absent.stdout).toContain('::notice::');
        const plain = run(r, head, range(r.b2, head));
        expect(plain.status, plain.stdout).toBe(1);
        expect(plain.stdout).toContain('is not an ancestor of');
        expect(plain.stdout).not.toContain('::notice::');
        // A range that is no rewrite does not get to wear the suffix.
        const fake = run(r, r.b2, `${range(r.b1, r.b2)} (rewrite)`);
        expect(fake.status, fake.stdout).toBe(1);
        expect(fake.stdout).toContain('nothing was rewritten');
        expect(fake.stdout).not.toContain('::notice::');
      } finally { cleanup(r); }
    });

    it('a clean update from the base branch after the range passes', () => {
      const r = repo();
      try {
        const head = r.from('update', () => r.g('merge', '-q', '--no-edit', 'main'));
        const ok = run(r, head, range(r.b1, r.b2));
        expect(ok.status, ok.stdout).toBe(0);
      } finally { cleanup(r); }
    });

    it('a merge with a hand-made change is refused', () => {
      const r = repo();
      try {
        const head = r.from('hand', () => {
          r.g('merge', '-q', '--no-commit', '--no-ff', 'main');
          r.put('src/x.ts', 'a\nb\nc\nslipped in\n');
          r.g('commit', '-q', '--no-edit');
        });
        const red = run(r, head, range(r.b1, r.b2));
        expect(red.status, red.stdout).toBe(1);
        expect(red.stdout).toContain("is not git's own merge of its parents");
      } finally { cleanup(r); }
    });

    it('a conflict resolved by hand is refused', () => {
      const r = repo(undefined, { conflict: true });
      try {
        const head = r.from('resolved', () => {
          expect(() => r.g('merge', '-q', '--no-edit', 'main'), 'the fixture has no conflict').toThrow();
          r.put('src/x.ts', 'a\nb\nc\nMAIN\n');
          r.g('commit', '-q', '--no-edit');
        });
        const red = run(r, head, range(r.b1, r.b2));
        expect(red.status, red.stdout).toBe(1);
        expect(red.stdout).toContain("is not git's own merge of its parents");
      } finally { cleanup(r); }
    });

    it("the checkout's attributes do not turn a conflict into git's own merge", () => {
      // `* merge=union` merges both sides without a conflict; a branch could bring that file.
      const r = repo(undefined, { conflict: true });
      try {
        writeFileSync(join(r.dir, '.gitattributes'), '* merge=union\n');
        const head = r.from('union', () => r.g('merge', '-q', '--no-edit', 'main'));
        // Control: with the checkout's attributes, git calls this merge clean.
        expect(r.g('merge-tree', '--write-tree', '--no-messages', r.b2, r.tip)).toMatch(/^[0-9a-f]{40}$/);
        const red = run(r, head, range(r.b1, r.b2));
        expect(red.status, red.stdout).toBe(1);
        expect(red.stdout).toContain("is not git's own merge of its parents");
      } finally { cleanup(r); }
    });

    it('a replace ref that grafts a foreign branch into main does not make it main', () => {
      const r = repo();
      try {
        const head = r.from('grafted', () => r.g('merge', '-q', '--no-edit', 'other'));
        const other = r.g('rev-parse', 'other');
        r.g('replace', '--graft', r.tip, `${r.tip}^`, other);
        // Control: with the graft, git itself now calls `other` an ancestor of main's tip.
        expect(() => r.g('merge-base', '--is-ancestor', other, r.tip)).not.toThrow();
        const red = run(r, head, range(r.b1, r.b2));
        expect(red.status, red.stdout).toBe(1);
        expect(red.stdout).toContain('merges a branch that is not the base branch');
      } finally { cleanup(r); }
    });

    it('a clean merge of a branch that is not the base branch is refused', () => {
      const r = repo();
      try {
        const head = r.from('foreign', () => r.g('merge', '-q', '--no-edit', 'other'));
        const red = run(r, head, range(r.b1, r.b2));
        expect(red.status, red.stdout).toBe(1);
        expect(red.stdout).toContain('merges a branch that is not the base branch');
      } finally { cleanup(r); }
    });

    it('a commit after the range is refused', () => {
      const r = repo();
      try {
        const head = r.from('later', () => { r.put('src/x.ts', 'a\nb\nc\nd\n'); r.g('commit', '-q', '-m', 'b3'); });
        const red = run(r, head, range(r.b1, r.b2));
        expect(red.status, red.stdout).toBe(1);
        expect(red.stdout).toContain('comes after the delta range');
      } finally { cleanup(r); }
    });

    it('an empty range, and a `<from>` that is not an ancestor of `<to>`, are refused', () => {
      const r = repo();
      try {
        const empty = run(r, r.b2, range(r.b2, r.b2));
        expect(empty.status, empty.stdout).toBe(1);
        expect(empty.stdout).toContain('is an empty range');
        const sideways = run(r, r.b2, range(r.tip, r.b2));
        expect(sideways.status, sideways.stdout).toBe(1);
        expect(sideways.stdout).toContain('is not an ancestor of');
      } finally { cleanup(r); }
    });

    it('a range ending outside the head, an unknown commit, and a shallow checkout are refused', () => {
      const r = repo();
      try {
        const outside = run(r, r.b2, range(r.m0, r.tip));
        expect(outside.status, outside.stdout).toBe(1);
        expect(outside.stdout).toContain("not in this head's history");
        const unknown = run(r, r.b2, `clean on deadbeef00..${r.b2.slice(0, 10)}`);
        expect(unknown.status, unknown.stdout).toBe(1);
        expect(unknown.stdout).toContain('`deadbeef00` is not a commit this checkout has');
        const shallow = mkdtempSync(join(tmpdir(), 'gr-delta-shallow-'));
        try {
          r.g('clone', '-q', '--depth', '1', '--no-single-branch', `file://${r.dir}`, shallow);
          const red = run(r, r.b2, range(r.b1, r.b2), { cwd: shallow });
          expect(red.status, red.stdout).toBe(1);
          expect(red.stdout).toContain('this checkout is shallow');
        } finally { rmSync(shallow, { recursive: true, force: true }); }
      } finally { cleanup(r); }
    });

    it('OLD base: the bare `clean` still passes, with a note', () => {
      const r = repo(`// script\n${UX_LINE_MARK}{}\n`);
      try {
        const ok = run(r, r.b2, 'clean');
        expect(ok.status, ok.stdout).toBe(0);
        expect(ok.stdout).toContain('predates the range');
      } finally { cleanup(r); }
    });
  });
});

describe('a run this script cannot judge is refused', () => {
  const script = fileURLToPath(new URL('../scripts/gate-record.mjs', import.meta.url));
  /** A checkout with one commit; `pro: true` gives it lynox-pro's marker directory. */
  function checkout(pro: boolean) {
    const dir = mkdtempSync(join(tmpdir(), 'gr-repo-'));
    const g = (...a: string[]) => {
      const r = spawnSync('git', a, { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
      if (r.status !== 0) throw new Error(r.stderr);
      return r.stdout.trim();
    };
    g('init', '-q', '-b', 'main');
    g('config', 'user.email', 't@example.invalid');
    g('config', 'user.name', 't');
    g('config', 'commit.gpgsign', 'false');
    if (pro) {
      mkdirSync(join(dir, OTHER_REPO_MARKER), { recursive: true });
      writeFileSync(join(dir, OTHER_REPO_MARKER, 'package.json'), '{}\n');
    }
    // The dir in the content: two fixtures made in the same second would otherwise share one SHA.
    writeFileSync(join(dir, 'README.md'), `${dir}\n`);
    g('add', '-A');
    g('commit', '-q', '-m', 'base');
    return { dir, head: g('rev-parse', 'HEAD') };
  }
  function run(r: { dir: string; head: string }, base: string, cwd = r.dir) {
    const body = join(r.dir, 'body.md');
    writeFileSync(body, '```gate-record\nhead: ' + r.head + '\ncloses: none\n```\n');
    const files = join(r.dir, 'files.txt');
    writeFileSync(files, 'README.md\n');
    const env = { ...process.env };
    delete env.REPO_PRIVATE;
    delete env.GITHUB_REPOSITORY;
    return spawnSync(process.execPath, [script, '--body-file', body, '--head', r.head, '--base', base, '--base-tip', r.head, '--files-file', files, '--repo-visibility', 'public'], { cwd, encoding: 'utf8', env });
  }

  it('from lynox-pro\'s checkout: exit 2, naming the script to run instead', () => {
    const r = checkout(true);
    try {
      const out = run(r, r.head);
      expect(out.status, out.stdout).toBe(2);
      expect(out.stdout).toContain("lynox-pro's own script");
      expect(out.stdout).not.toContain('gate-record: ok');
    } finally { rmSync(r.dir, { recursive: true, force: true }); }
  });

  it('from a subdirectory of that checkout too: the marker is read at the top', () => {
    const r = checkout(true);
    try {
      mkdirSync(join(r.dir, 'sub'));
      expect(run(r, r.head, join(r.dir, 'sub')).status).toBe(2);
    } finally { rmSync(r.dir, { recursive: true, force: true }); }
  });

  it('`--base main` (a local branch) is refused; the same commit by SHA passes', () => {
    const r = checkout(false);
    try {
      const named = run(r, 'main');
      expect(named.status, named.stdout).toBe(2);
      expect(named.stdout).toContain('`--base main` resolves through a local branch');
      const sha = run(r, r.head);
      expect(sha.status, sha.stdout).toBe(0);
      expect(sha.stdout).toContain('gate-record: ok');
    } finally { rmSync(r.dir, { recursive: true, force: true }); }
  });

  it('from outside any git checkout (a lane directory): exit 2', () => {
    const r = checkout(false);
    const bare = mkdtempSync(join(tmpdir(), 'gr-nogit-'));
    try {
      const out = run(r, r.head, bare);
      expect(out.status, out.stdout).toBe(2);
      expect(out.stdout).toContain('not inside a git checkout');
    } finally { rmSync(r.dir, { recursive: true, force: true }); rmSync(bare, { recursive: true, force: true }); }
  });

  it('a head this checkout does not have (the other repo\'s body): exit 2; its own head passes', () => {
    const r = checkout(false);
    const other = checkout(false);
    try {
      const out = run({ dir: r.dir, head: other.head }, r.head);
      expect(out.status, out.stdout).toBe(2);
      expect(out.stdout).toContain(`\`--head ${other.head}\` is not a commit in this checkout`);
      expect(run(r, r.head).status).toBe(0);
    } finally { rmSync(r.dir, { recursive: true, force: true }); rmSync(other.dir, { recursive: true, force: true }); }
  });

  it('`--base main~0` and `@~0` (a suffix on the local branch, or on HEAD) are refused too', () => {
    const r = checkout(false);
    try {
      const out = run(r, 'main~0');
      expect(out.status, out.stdout).toBe(2);
      expect(out.stdout).toContain('`--base main~0` resolves through a local branch');
      // `@` is git's shorthand for HEAD, which on a branch resolves through it.
      expect(run(r, '@~0').status).toBe(2);
    } finally { rmSync(r.dir, { recursive: true, force: true }); }
  });

  it('this repo does not carry the marker it refuses (else every run here would be refused)', () => {
    expect(existsSync(join(fileURLToPath(new URL('..', import.meta.url)), OTHER_REPO_MARKER))).toBe(false);
    // Positive control: the same probe finds a directory this repo does have.
    expect(existsSync(join(fileURLToPath(new URL('..', import.meta.url)), 'scripts'))).toBe(true);
  });

  it('the pure check: own checkout, known head and SHAs → nothing; each wrong input → one reason', () => {
    const none = { tops: ['/c'], exists: () => false, head: 'h', headKnown: () => true, base: 'abc', baseTip: 'def', localBranch: () => false };
    expect(wrongRunErrors(none)).toEqual([]);
    expect(wrongRunErrors({ ...none, exists: (p: string) => p === join('/c', OTHER_REPO_MARKER) })).toHaveLength(1);
    // Every checkout the run reads is checked, not only the first.
    expect(wrongRunErrors({ ...none, tops: ['/c', '/d'], exists: (p: string) => p === join('/d', OTHER_REPO_MARKER) })).toHaveLength(1);
    expect(wrongRunErrors({ ...none, tops: [] })[0]).toContain('not inside a git checkout');
    expect(wrongRunErrors({ ...none, headKnown: () => false })[0]).toContain('`--head h` is not a commit in this checkout');
    expect(wrongRunErrors({ ...none, localBranch: (n: string) => n === 'def' })[0]).toContain('`--base-tip def`');
  });

});

describe('the `security:` line names the model of the round', () => {
  // The rule: a security round runs on Opus, on Fable when Opus answers 429, never on Sonnet.
  // Before the model was part of the line, `own round, no findings` passed whatever ran it.
  const sec = (security: string, over: Record<string, unknown> = {}) =>
    evaluate({ body: record({ gates: 'code-review, security, delta', security }), head: HEAD, files: SEC, ...over });

  it('accepts the two models the rule allows, under every origin', () => {
    for (const origin of ['own round', 'leaning on the parity run', 'origin unclear'])
      for (const model of ['opus', 'fable', 'Opus', ' FABLE '])
        expect(sec(`${origin} (${model}), no findings`), `${origin} (${model})`).toMatchObject({ ok: true });
    expect(SECURITY_MODELS).toEqual(['opus', 'fable']);
  });

  it('refuses Sonnet and every other name — an ALLOW list, not a deny list of one', () => {
    for (const origin of ['own round', 'leaning on the parity run', 'origin unclear'])
      for (const model of ['sonnet', 'Sonnet', 'haiku', 'sonet', 'opus or sonnet', 'gpt']) {
        const v = sec(`${origin} (${model}), no findings`);
        expect(v.ok, `${origin} (${model})`).toBe(false);
        expect(v.errors.join(' '), `${origin} (${model})`).toContain(`names the model \`${model.toLowerCase()}\``);
      }
  });

  it('refuses a missing model under every origin, `origin unclear` included', () => {
    for (const line of ['own round, no findings', 'leaning on the parity run, no findings',
                        'origin unclear, no findings', 'own round (), no findings', 'own round (  ), no findings']) {
      const v = sec(line);
      expect(v.ok, line).toBe(false);
      expect(v.errors.join(' '), line).toContain('names no model');
    }
  });

  it('keeps a parenthesis inside a `leaning on` reference in the reference', () => {
    // The reference is lazy, so the model slot must not be able to take half of it.
    expect(sec('leaning on the (old) parity run (opus), no findings')).toMatchObject({ ok: true });
    const v = sec('leaning on the (opus) parity run, no findings');
    expect(v.ok).toBe(false);
    expect(v.errors.join(' ')).toContain('names no model');
  });

  it('refuses a reference that names a model, in any shape', () => {
    // The lazy reference may hold a parenthesis, so a Sonnet name parked in it with `(opus)` behind
    // would pass. A shape rule missed `(sonnet) x (opus)` and refused `(#123) (opus)`; the rule
    // is the model WORD outside the model slot.
    for (const line of ['leaning on the run (sonnet) (opus), no findings', 'leaning on the run (sonnet) x (opus), no findings',
                        'leaning on the run [sonnet] (opus), no findings', 'leaning on the run (sonnet) \u200b(opus), no findings',
                        'leaning on the sonnet run (opus), no findings', 'leaning on the Opus parity run (opus), no findings',
                        'leaning on the fable run (opus), no findings', 'leaning on the haiku scan (opus), no findings']) {
      const v = sec(line);
      expect(v.ok, line).toBe(false);
      expect(v.errors.join(' '), line).toContain('the reference names a model');
    }
    // Controls: a parenthesis, a PR number, and a word that merely CONTAINS a model name stay allowed.
    for (const line of ['leaning on the (old) parity run (opus), no findings', 'leaning on run (#123) (opus), no findings',
                        'leaning on the run) (opus), no findings', 'leaning on the magnum-opusx run (fable), no findings'])
      expect(sec(line), line).toMatchObject({ ok: true });
  });

  it('says the model sat behind a comma rather than "names no model"', () => {
    const e = sec('leaning on a, b (opus), no findings').errors.join(' ');
    expect(e).toContain('comes after a comma');
    expect(e).not.toContain('names no model');
    // Every model word, not only the allowed one: a Sonnet name behind the comma is the same mistake.
    for (const model of ['sonnet', 'fable', 'haiku'])
      expect(sec(`leaning on a, b (${model}), no findings`).errors.join(' '), model).toContain('comes after a comma');
    // The fix it names follows the origin: only a `leaning on` line has a reference to rewrite.
    expect(e).toContain('write the reference without one');
    for (const line of ['own round, (opus), no findings', 'origin unclear, x (opus), no findings']) {
      const o = sec(line).errors.join(' ');
      expect(o, line).toContain('comes after a comma');
      expect(o, line).toContain('right after the origin');
      expect(o, line).not.toContain('write the reference without one');
    }
    // The plain missing case keeps its own message — also when the result holds a parenthesis that
    // is not a model.
    expect(sec('leaning on a b, no findings').errors.join(' ')).toContain('names no model');
    const other = sec('own round, 2 findings (x), 2 fixed').errors.join(' ');
    expect(other).toContain('names no model');
    expect(other).not.toContain('comes after a comma');
  });

  it('refuses an over-long line before the pattern runs — the pattern is polynomial on whitespace', () => {
    const long = `leaning on ${' '.repeat(5000)}x (opus), no findings`;
    const t0 = Date.now();
    const v = sec(long);
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(v.ok).toBe(false);
    expect(v.errors.join(' ')).toContain(`may be at most ${SECURITY_LINE_MAX}`);
    // The boundary: exactly the cap still parses (control), one more does not.
    const pad = (n: number) => `leaning on ${'x'.repeat(n - 'leaning on  (opus), no findings'.length)} (opus), no findings`;
    expect(pad(SECURITY_LINE_MAX)).toHaveLength(SECURITY_LINE_MAX);
    expect(sec(pad(SECURITY_LINE_MAX))).toMatchObject({ ok: true });
    expect(sec(pad(SECURITY_LINE_MAX + 1)).ok).toBe(false);
  });

  it('the result half is still read after the model', () => {
    const v = sec('own round (opus), 2 findings, 1 fixed');
    expect(v.ok).toBe(false);
    expect(v.errors.join(' ')).toMatch(/sums to 1, not 2/);
  });

  it('the missing-line message shows the model', () => {
    const e = evaluate({ body: record({ gates: 'code-review, security, delta' }), head: HEAD, files: SEC }).errors.join(' ');
    expect(e).toContain('own round (opus), no findings');
  });

  it('a diff that does not owe security is not asked for a model', () => {
    // The line is there and has no model (or a refused one), and the diff owes no security gate.
    for (const security of ['own round, no findings', 'own round (sonnet), no findings'])
      expect(evaluate({ body: record({ security }), head: HEAD, files: CODE }).ok, security).toBe(true);
  });

  it('the transition: a base from before the rule owes no model, and the run says so', () => {
    const old = sec('own round, no findings', { securityModel: { predates: true } });
    expect(old.ok).toBe(true);
    expect(old.notes.join(' ')).toContain('security: the model is not owed');
    // Only the MODEL is waived: the rest of the line is still checked.
    expect(sec('own round, 2 findings, 1 fixed', { securityModel: { predates: true } }).ok).toBe(false);
    expect(sec('own round, no findings', { securityModel: { predates: false } }).ok).toBe(false);
  });

  it('securityModelPredates reads the base the way the other transitions do', () => {
    expect(securityModelPredates({ base: 'b', read: () => 'export const x = 1;' })).toBe(true);
    expect(securityModelPredates({ base: 'b', read: () => null })).toBe(true);
    expect(securityModelPredates({ base: 'b', read: () => `x\n${SECURITY_MODEL_MARK}m, l) {}` })).toBe(false);
    expect(securityModelPredates({ base: '', read: () => 'x' })).toBe(false);
    expect(securityModelPredates({ base: 'b', read: () => { throw new Error('gone'); } })).toBe(false);
  });

  it('securityModelErrors on its own', () => {
    expect(securityModelErrors('opus', 'l')).toEqual([]);
    expect(securityModelErrors(' Fable ', 'l')).toEqual([]);
    expect(securityModelErrors(undefined, 'l')[0]).toContain('names no model');
    expect(securityModelErrors('sonnet', 'l')[0]).toContain('names the model `sonnet`');
  });
});

describe('gate-record CLI — `main` hands the `security:` model transition to evaluate', () => {
  const SCRIPT = fileURLToPath(new URL('../scripts/gate-record.mjs', import.meta.url));
  const git = (cwd: string, ...args: string[]): string => {
    const r = spawnSync('git', args, { cwd, encoding: 'utf-8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  const SEC_FILE = SEC[0];

  /** A repo whose base carries `script` as the gate-record script, and a head that changes a security path. */
  function run(script: string, security: string, delta = 'clean'): { code: number; out: string } {
    const dir = mkdtempSync(join(tmpdir(), 'lynox-gr-secm-'));
    try {
      git(dir, 'init', '--quiet', '--initial-branch=main');
      git(dir, 'config', 'user.name', 't');
      git(dir, 'config', 'user.email', 't@t.t');
      git(dir, 'config', 'commit.gpgsign', 'false');
      mkdirSync(join(dir, 'scripts'), { recursive: true });
      writeFileSync(join(dir, 'scripts/gate-record.mjs'), script, 'utf-8');
      git(dir, 'add', '-A');
      git(dir, 'commit', '--quiet', '-m', 'base');
      const base = git(dir, 'rev-parse', 'HEAD');
      mkdirSync(join(dir, SEC_FILE, '..'), { recursive: true });
      writeFileSync(join(dir, SEC_FILE), 'export const x = 1;\n', 'utf-8');
      git(dir, 'add', '-A');
      git(dir, 'commit', '--quiet', '-m', 'head');
      const head = git(dir, 'rev-parse', 'HEAD');
      const body = ['## S', '', '```gate-record', `head: ${head}`,
        'gates: code-review, security, delta', 'review: 1 opus round, no findings', `security: ${security}`,
        `delta: ${delta} on ${base}..${head}`, 'mutations: 3 killed, 0 survived',
        'ux: not user-facing — a test fixture', 'closes: none', '```', ''].join('\n');
      writeFileSync(join(dir, 'body.txt'), body, 'utf-8');
      writeFileSync(join(dir, 'files.txt'), `${SEC_FILE}\n`, 'utf-8');
      const r = spawnSync(process.execPath, [SCRIPT,
        '--body-file', join(dir, 'body.txt'), '--head', head, '--base', base, '--base-tip', base,
        '--files-file', join(dir, 'files.txt'), '--repo-visibility', 'public'],
        { encoding: 'utf-8', cwd: dir, env: (() => { const e = { ...process.env }; delete e.REPO_PRIVATE; delete e.GITHUB_REPOSITORY; return e; })() });
      return { code: r.status ?? -1, out: `${r.stdout}${r.stderr}` };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const CURRENT = readFileSync(SCRIPT, 'utf-8');

  it('a base with the rule: Sonnet and a missing model fail, Opus passes (control)', () => {
    const sonnet = run(CURRENT, 'own round (sonnet), no findings');
    expect(sonnet.code, sonnet.out).toBe(1);
    expect(sonnet.out).toContain('names the model `sonnet`');
    const none = run(CURRENT, 'own round, no findings');
    expect(none.code, none.out).toBe(1);
    expect(none.out).toContain('names no model');
    const opus = run(CURRENT, 'own round (opus), no findings');
    expect(opus.code, opus.out).toBe(0);
  }, 60_000);

  it('`delta: filed privately on <from>..<to>` passes end to end; a count in its place fails', () => {
    const filed = run(CURRENT, 'own round (opus), no findings', 'filed privately');
    expect(filed.code, filed.out).toBe(0);
    const counted = run(CURRENT, 'own round (opus), no findings', 'filed: 2');
    expect(counted.code, counted.out).toBe(1);
    expect(counted.out).toContain('filed privately on <from>..<to>');
  }, 60_000);

  it('a base from before the rule: no model owed, and the run says so', () => {
    const old = run(CURRENT.split(SECURITY_MODEL_MARK).join('export function securityModelErrorsOld('), 'own round, no findings');
    expect(old.code, old.out).toBe(0);
    expect(old.out).toContain('security: the model is not owed');
  }, 60_000);
});

/**
 * agent-awareness: a diff that adds a tool, a route or a UI page says whether the agent was told.
 * Warning only — every case here also checks that the verdict stays ok.
 */
describe('agent-awareness: what the diff adds', () => {
  const B = 'b'.repeat(40);
  const H = 'c'.repeat(40);
  const reader = (tree: Record<string, Record<string, string>>) => (sha: string, path: string): string | null => {
    const at = tree[sha];
    if (!at) throw new Error(`no commit ${sha}`);
    return at[path] ?? null;
  };
  const tool = (name: string) => `export const t = {\n  definition: {\n    name: '${name}',\n    description: 'x',\n  },\n};\n`;
  const TOOL_FILE = 'src/tools/builtin/bulk.ts';

  it('TOOL, positive: a second tool in an EXISTING file is an addition', () => {
    const r = agentAwarenessOwed({ files: [TOOL_FILE], base: B, head: H, read: reader({
      [B]: { [TOOL_FILE]: tool('bulk_plan') },
      [H]: { [TOOL_FILE]: tool('bulk_plan') + tool('bulk_status') },
    }) });
    expect(r.adds).toEqual([`${TOOL_FILE} adds the tool \`bulk_status\``]);
  });

  it('TOOL, negative: a tool moved to a new file under the same name is not', () => {
    const r = agentAwarenessOwed({ files: [TOOL_FILE, 'src/tools/builtin/bulk-status.ts'], base: B, head: H, read: reader({
      [B]: { [TOOL_FILE]: tool('bulk_plan') + tool('bulk_status') },
      [H]: { [TOOL_FILE]: tool('bulk_plan'), 'src/tools/builtin/bulk-status.ts': tool('bulk_status') },
    }) });
    expect(r.adds).toEqual([]);
  });

  it('TOOL, negative: an edited description of a known tool is not', () => {
    const r = agentAwarenessOwed({ files: [TOOL_FILE], base: B, head: H, read: reader({
      [B]: { [TOOL_FILE]: tool('bulk_plan') },
      [H]: { [TOOL_FILE]: tool('bulk_plan').replace("'x'", "'a clearer text'") },
    }) });
    expect(r.adds).toEqual([]);
  });

  const SERVER = 'src/server/http-api.ts';
  const dyn = (m: string, p: string) => `this.dynamicRoutes.push(parseDynamicRoute('user', '${m}', '${p}', async () => {}));\n`;

  it('ROUTE, positive: a new dynamic route and a new static /api/ path are additions', () => {
    const r = agentAwarenessOwed({ files: [SERVER], base: B, head: H, read: reader({
      [B]: { [SERVER]: dyn('GET', '/api/runs/active') },
      [H]: { [SERVER]: dyn('GET', '/api/runs/active') + dyn('POST', '/api/bulk/:id/run') + "if (pathname === '/api/bulk/help') {}\n" },
    }) });
    expect(r.adds).toEqual([
      `${SERVER} adds the route \`POST /api/bulk/:id/run\``,
      `${SERVER} adds the route \`/api/bulk/help\``,
    ]);
  });

  it('ROUTE, negative: a changed handler body of a known route is not', () => {
    const r = agentAwarenessOwed({ files: [SERVER], base: B, head: H, read: reader({
      [B]: { [SERVER]: dyn('GET', '/api/runs/active') },
      [H]: { [SERVER]: dyn('GET', '/api/runs/active').replace('{}', '{ return 1; }') },
    }) });
    expect(r.adds).toEqual([]);
  });

  const PAGE = 'packages/web-ui/src/routes/app/bulk/+page.svelte';

  it('UI PAGE, positive: a +page.svelte the base does not have', () => {
    const r = agentAwarenessOwed({ files: [PAGE], base: B, head: H, read: reader({ [B]: {}, [H]: { [PAGE]: '<h1>Bulk</h1>' } }) });
    expect(r.adds).toEqual([`${PAGE} adds a UI page`]);
  });

  it('UI PAGE, negative: an edited page and a new component are not', () => {
    const COMP = 'packages/web-ui/src/lib/components/BulkCard.svelte';
    const r = agentAwarenessOwed({ files: [PAGE, COMP], base: B, head: H, read: reader({
      [B]: { [PAGE]: '<h1>Bulk</h1>' },
      [H]: { [PAGE]: '<h1>Bulk runs</h1>', [COMP]: '<div />' },
    }) });
    expect(r.adds).toEqual([]);
  });

  it('tests are never a trigger, and a diff without a relevant file reads nothing', () => {
    const boom = () => { throw new Error('read'); };
    expect(agentAwarenessOwed({ files: ['src/tools/builtin/bulk.test.ts', 'tests/x.test.ts', 'docs/a.md'], base: B, head: H, read: boom })).toEqual({ adds: [] });
  });

  it('without a base it says it could not judge, and does not guess', () => {
    const r = agentAwarenessOwed({ files: [TOOL_FILE], base: '', head: H, read: reader({}) });
    expect(r.adds).toEqual([]);
    expect(r.unjudged).toContain(TOOL_FILE);
  });
});

describe('agent-awareness: the line', () => {
  const owed = { adds: ['src/tools/builtin/bulk.ts adds the tool `bulk_status`'] };
  const none = { adds: [] as string[] };

  it('missing where something is added: a warning naming the trigger file', () => {
    const w = agentAwarenessWarnings(undefined, owed);
    expect(w).toHaveLength(1);
    expect(w[0]).toContain('src/tools/builtin/bulk.ts adds the tool `bulk_status`');
    expect(w[0]).toContain('agent-awareness: updated <briefing|catalog|tool-text>');
  });

  it('missing where nothing is added: silent', () => {
    expect(agentAwarenessWarnings(undefined, none)).toEqual([]);
  });

  it.each([
    'updated briefing', 'updated tool-text', 'updated briefing, tool-text', 'updated catalog + briefing',
    'nachgeführt Katalog', 'nachgeführt Tool-Text', 'not needed: an internal route the agent never calls',
    'bewusst nicht: eine Betreiber-Seite',
  ])('both forms and their aliases parse: %s', (v) => {
    expect(agentAwarenessWarnings(v, owed)).toEqual([]);
  });

  it.each([
    ['the agent knows', 'not one of the two forms'],
    ['updated the docs', 'not one of briefing, catalog, tool-text'],
    ['not needed:', 'names no reason'],
    ['updated', 'not one of the two forms'],
  ])('free text warns: %s', (v, msg) => {
    const w = agentAwarenessWarnings(v, owed);
    expect(w).toHaveLength(1);
    expect(w[0]).toContain(msg);
  });

  it('a malformed line warns even where nothing is added', () => {
    expect(agentAwarenessWarnings('the agent knows', none)).toHaveLength(1);
  });
});

describe('agent-awareness: through evaluate, warning only', () => {
  const owed = { adds: ['src/tools/builtin/bulk.ts adds the tool `bulk_status`'] };
  const ux = { line: true, review: false, why: [] as string[] };
  const files = ['src/tools/builtin/bulk.ts'];
  // A tool file owes the security gate; the record carries it so that only agent-awareness is judged here.
  const body = (extra: Record<string, string> = {}) => record({ gates: 'code-review, delta, security', security: 'own round (opus), no findings', ux: 'not user-facing — tool only', ...extra });

  it('a missing line on a diff that adds a tool: ok, with the warning', () => {
    const v = evaluate({ body: body(), head: HEAD, files, visibility: 'private', ux, agentAwareness: owed });
    expect(v.ok, JSON.stringify(v)).toBe(true);
    expect(v.warnings?.join('\n')).toContain('adds the tool `bulk_status`');
  });

  it('the same diff with the line: ok, no warning', () => {
    const v = evaluate({ body: body({ 'agent-awareness': 'updated tool-text' }), head: HEAD, files, visibility: 'private', ux, agentAwareness: owed });
    expect(v.ok, JSON.stringify(v)).toBe(true);
    expect(v.warnings ?? []).toEqual([]);
  });

  it('a public record keeps the warning NEXT TO an open-work warning of its own', () => {
    // The body also says work is put off, so the public path has a warning of its own to merge:
    // with only one source, dropping the record's warnings there went unseen.
    const PUT_OFF = 'Marking it revoked comes with the admin route of the next change.';
    const v = evaluate({ body: `${body()}\n${PUT_OFF}\n`, head: HEAD, files, visibility: 'public', ux, agentAwareness: owed });
    expect(v.ok, JSON.stringify(v)).toBe(true);
    expect(v.warnings?.join('\n')).toContain('agent-awareness:');
    expect(v.warnings?.join('\n')).toContain('may say that work is left open');
  });
});

describe('gate-record CLI — `main` judges agent-awareness from git, and only warns', () => {
  const script = fileURLToPath(new URL('../scripts/gate-record.mjs', import.meta.url));
  const TOOL = 'src/tools/builtin/t.ts';
  const tool = (name: string) => `export const t = { definition: { name: '${name}', description: 'x' } };\n`;
  function repo() {
    const dir = mkdtempSync(join(tmpdir(), 'gr-aa-'));
    const g = (...a: string[]) => {
      const r = spawnSync('git', a, { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
      if (r.status !== 0) throw new Error(r.stderr);
      return r.stdout.trim();
    };
    g('init', '-q');
    g('config', 'user.email', 't@example.invalid');
    g('config', 'user.name', 't');
    g('config', 'commit.gpgsign', 'false');
    mkdirSync(join(dir, 'src/tools/builtin'), { recursive: true });
    writeFileSync(join(dir, TOOL), tool('a'));
    g('add', '-A');
    g('commit', '-q', '-m', 'base');
    const base = g('rev-parse', 'HEAD');
    writeFileSync(join(dir, TOOL), tool('a') + tool('b'));
    g('commit', '-q', '-am', 'head');
    return { dir, base, head: g('rev-parse', 'HEAD') };
  }
  function run(r: { dir: string; base: string; head: string }, aa: string | undefined) {
    const ev = join(r.dir, 'event.json');
    const files = join(r.dir, 'files.txt');
    const rec = record({
      head: r.head.slice(0, 12), gates: 'code-review, delta, security', security: 'own round (opus), no findings',
      ux: 'not user-facing — a tool', ...(aa ? { 'agent-awareness': aa } : {}),
    });
    writeFileSync(ev, JSON.stringify({ pull_request: { title: 'Add a tool', body: rec } }));
    writeFileSync(files, `${TOOL}\n`);
    const env = { ...process.env };
    delete env.REPO_PRIVATE;
    delete env.GITHUB_REPOSITORY;
    return spawnSync(process.execPath, [script, '--event-file', ev, '--head', r.head, '--base', r.base, '--files-file', files, '--repo-visibility', 'private'], { cwd: r.dir, encoding: 'utf8', env });
  }

  it('a new tool without the line: exit 0 and a warning that names the file and the tool', () => {
    const r = repo();
    try {
      const out = run(r, undefined);
      expect(out.status, out.stdout).toBe(0);
      expect(out.stdout).toContain('::warning::gate-record: agent-awareness: src/tools/builtin/t.ts adds the tool `b`');
    } finally { rmSync(r.dir, { recursive: true, force: true }); }
  });

  it('the same with the line: exit 0, no agent-awareness warning', () => {
    const r = repo();
    try {
      const out = run(r, 'updated tool-text');
      expect(out.status, out.stdout).toBe(0);
      expect(out.stdout).not.toContain('agent-awareness');
    } finally { rmSync(r.dir, { recursive: true, force: true }); }
  });
});

describe('agent-awareness: every registration form the code uses (review round 1)', () => {
  const B = 'b'.repeat(40);
  const H = 'c'.repeat(40);
  const SERVER = 'src/server/http-api.ts';
  const reader = (tree: Record<string, Record<string, string>>) => (sha: string, path: string): string | null => tree[sha]?.[path] ?? null;
  const adds = (base: string, head: string) => agentAwarenessOwed({ files: [SERVER], base: B, head: H, read: reader({ [B]: { [SERVER]: base }, [H]: { [SERVER]: head } }) }).adds;
  const KNOWN = "this.addStatic('user', 'GET /api/threads', h);\n";

  it('addStatic and addCpAdminRoute routes are additions', () => {
    expect(adds(KNOWN, KNOWN + "this.addStatic('user', 'GET /api/approvals', h);\nthis.addCpAdminRoute('POST /api/auth/owner-sessions/end', h);\n")).toEqual([
      `${SERVER} adds the route \`GET /api/approvals\``,
      `${SERVER} adds the route \`POST /api/auth/owner-sessions/end\``,
    ]);
  });

  it('a path in backticks is an addition, keyed by its literal text', () => {
    expect(adds(KNOWN, KNOWN + 'this.dynamicRoutes.push(parseDynamicRoute(\'user\', \'POST\', `/api/bulk/runs/:id/${verb}`, h));\n'))
      .toEqual([`${SERVER} adds the route \`POST /api/bulk/runs/:id/\${verb}\``]);
  });

  it('a route that only changes its registration style is not new', () => {
    expect(adds("this.dynamicRoutes.push(parseDynamicRoute('user', 'GET', '/api/threads', h));\n", KNOWN)).toEqual([]);
  });

  it('a tool whose name is a constant is an addition, keyed by the constant', () => {
    const F = 'src/orchestrator/runtime-adapter.ts';
    const r = agentAwarenessOwed({ files: [F], base: B, head: H, read: reader({
      [B]: { [F]: 'const x = 1;\n' },
      [H]: { [F]: 'const t = { definition: {\n  name: FAIL_STEP_TOOL_NAME,\n} };\n' },
    }) });
    expect(r.adds).toEqual([`${F} adds the tool \`FAIL_STEP_TOOL_NAME\``]);
  });

  it('a name git printed quoted is unjudged, never silently skipped', () => {
    const r = agentAwarenessOwed({ files: ['"src/tools/builtin/\\303\\244.ts"'], base: B, head: H, read: reader({}) });
    expect(r.adds).toEqual([]);
    expect(r.unjudged).toContain('quoted');
  });

  it('a quoted name hides no other addition, and a quoted doc raises no note', () => {
    const T = 'src/tools/builtin/t.ts';
    const tree = reader({ [B]: { [T]: 'const x = 1;\n' }, [H]: { [T]: "const t = { definition: { name: 'new_tool' } };\n" } });
    const doc = agentAwarenessOwed({ files: ['"docs/a\\tb.md"', T], base: B, head: H, read: tree });
    expect(doc).toEqual({ adds: [`${T} adds the tool \`new_tool\``] });
    const code = agentAwarenessOwed({ files: ['"src/tools/builtin/\\303\\244.ts"', T], base: B, head: H, read: tree });
    expect(code.adds).toEqual([`${T} adds the tool \`new_tool\``]);
    expect(code.unjudged).toContain('quoted');
  });
});

describe('agent-awareness: the line, review round 1', () => {
  const owed = { adds: ['src/server/http-api.ts adds the route `GET /api/approvals`'] };

  it.each(['not needed — only the operator calls it', 'not needed - only the operator calls it', 'bewusst nicht — Betreiber'])('the dash the ux line teaches is a separator too: %s', (v) => {
    expect(agentAwarenessWarnings(v, owed)).toEqual([]);
  });

  it('`updated` with only a separator says it names no kind', () => {
    const w = agentAwarenessWarnings('updated ,', owed);
    expect(w).toHaveLength(1);
    expect(w[0]).toContain('names no kind');
  });

  const ux = { line: true, review: false, why: [] as string[] };
  const files = ['src/server/http-api.ts'];
  const SEC = { gates: 'code-review, delta, security', security: 'own round (opus), no findings', ux: 'not user-facing — a route' };

  it('a MALFORMED line through evaluate: ok, with the warning, not an error', () => {
    const v = evaluate({ body: record({ ...SEC, 'agent-awareness': 'the agent knows' }), head: HEAD, files, visibility: 'private', ux, agentAwareness: owed });
    expect(v.ok, JSON.stringify(v)).toBe(true);
    expect(v.warnings?.join('\n')).toContain('is not one of the two forms');
  });

  it('the warning stays when the record fails for another reason', () => {
    const v = evaluate({ body: record({ ...SEC, ux: '' }), head: HEAD, files, visibility: 'private', ux, agentAwareness: owed });
    expect(v.ok).toBe(false);
    expect(v.warnings?.join('\n')).toContain('adds the route `GET /api/approvals`');
    expect(v.errors?.join('\n')).not.toContain('agent-awareness');
  });
});

describe('gate-record — printed text cannot start a workflow command (security round)', () => {
  it.each([
    ['LF', 'a\n::stop-commands::t', 'a%0A::stop-commands::t'],
    ['CR', 'a\r::add-mask::x', 'a%0D::add-mask::x'],
    ['%', 'a%0A::error::forged', 'a%250A::error::forged'],
  ])('commandText escapes %s', (_k, raw, escaped) => {
    expect(commandText(raw)).toBe(escaped);
    expect(commandText(raw)).not.toMatch(/[\r\n]/);
  });

  it('the control: a plain warning is unchanged', () => {
    expect(commandText('agent-awareness: src/tools/builtin/t.ts adds the tool `b`')).toBe('agent-awareness: src/tools/builtin/t.ts adds the tool `b`');
  });

  it('a multi-line git stderr in a warning stays one line', () => {
    expect(commandText('cannot read src/server/x.ts: fatal: bad object\nusage: git cat-file\n::warning::x').split('\n')).toHaveLength(1);
  });

  it('a note is printed line by line behind the mark, with `##[` defused', () => {
    const seen: string[] = [];
    const log = console.log;
    console.log = (s: string) => { seen.push(s); };
    try { logLines('first\n::stop-commands::t\r\nsrc/##[add-mask]x.ts'); } finally { console.log = log; }
    expect(seen).toEqual(['gate-record: first', 'gate-record: ::stop-commands::t', 'gate-record: src/# #[add-mask]x.ts']);
  });

  // The call sites in `main`, end to end: the unit tests above call the helpers directly, so a
  // site that printed raw again would leave them green.
  function cliRun(write: (dir: string) => string, over: Record<string, string> | ((base: string, head: string) => Record<string, string>)) {
    const script = fileURLToPath(new URL('../scripts/gate-record.mjs', import.meta.url));
    const dir = mkdtempSync(join(tmpdir(), 'gr-site-'));
    try {
      const g = (...a: string[]) => {
        const r = spawnSync('git', a, { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
        if (r.status !== 0) throw new Error(r.stderr);
        return r.stdout.trim();
      };
      g('init', '-q'); g('config', 'user.email', 't@example.invalid'); g('config', 'user.name', 't'); g('config', 'commit.gpgsign', 'false');
      writeFileSync(join(dir, 'README.md'), 'x\n');
      // The real script at the base, so its fields do not read as "predates" and notes about them stay quiet.
      mkdirSync(join(dir, 'scripts'), { recursive: true });
      writeFileSync(join(dir, 'scripts/gate-record.mjs'), readFileSync(script, 'utf-8'));
      g('add', '-A'); g('commit', '-q', '-m', 'base');
      const base = g('rev-parse', 'HEAD');
      const file = write(dir);
      g('add', '-A'); g('commit', '-q', '-m', 'head');
      const head = g('rev-parse', 'HEAD');
      const ev = join(dir, 'event.json');
      writeFileSync(ev, JSON.stringify({ pull_request: { title: 'A change', body: record({ head: head.slice(0, 12), ...(typeof over === 'function' ? over(base, head) : over) }) } }));
      writeFileSync(join(dir, 'files.txt'), `${file}\n`);
      const env = { ...process.env };
      delete env.REPO_PRIVATE; delete env.GITHUB_REPOSITORY;
      return spawnSync(process.execPath, [script, '--event-file', ev, '--head', head, '--base', base, '--files-file', join(dir, 'files.txt'), '--base-tip', base, '--repo-visibility', 'private'], { cwd: dir, encoding: 'utf8', env });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
  const lines = (out: string) => out.split(/\r\n|\r|\n/);

  it('end to end, the ERROR site: a record line with a lone CR prints no second workflow line', () => {
    const out = cliRun((dir) => { writeFileSync(join(dir, 'README.md'), 'y\n'); return 'README.md'; },
      { closes: 'none\nnot a field\r::stop-commands::tok' });
    expect(out.status, out.stdout).toBe(1);
    expect(out.stdout).toContain('%0D::stop-commands::tok');
    expect(lines(out.stdout).filter((l) => l.startsWith('::stop-commands'))).toEqual([]);
  });

  it('end to end, the NOTE site: a note quoting a `##[` path prints it defused', () => {
    const PAGE = 'packages/web-ui/src/routes/##[add-mask]x/+page.svelte';
    const out = cliRun((dir) => {
      mkdirSync(join(dir, 'packages/web-ui/src/routes/##[add-mask]x'), { recursive: true });
      writeFileSync(join(dir, PAGE), '<p>x</p>\n');
      return PAGE;
    }, (base, head) => ({ ux: 'reviewed U-042', delta: `clean on ${base.slice(0, 12)}..${head.slice(0, 12)}`, 'agent-awareness': 'not needed: a test page' }));
    // Notes print only for a record that passes.
    expect(out.status, out.stdout).toBe(0);
    expect(out.stdout).toContain('# #[add-mask]');
    expect(out.stdout).not.toContain('##[add-mask]');
  });

  it('end to end: a backtick route with a line break prints no second workflow line', () => {
    const script = fileURLToPath(new URL('../scripts/gate-record.mjs', import.meta.url));
    const dir = mkdtempSync(join(tmpdir(), 'gr-cmd-'));
    try {
      const g = (...a: string[]) => {
        const r = spawnSync('git', a, { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
        if (r.status !== 0) throw new Error(r.stderr);
        return r.stdout.trim();
      };
      g('init', '-q'); g('config', 'user.email', 't@example.invalid'); g('config', 'user.name', 't'); g('config', 'commit.gpgsign', 'false');
      const F = 'src/server/x.ts';
      mkdirSync(join(dir, 'src/server'), { recursive: true });
      writeFileSync(join(dir, F), "if (pathname === '/api/a') {}\n");
      g('add', '-A'); g('commit', '-q', '-m', 'base');
      const base = g('rev-parse', 'HEAD');
      writeFileSync(join(dir, F), "if (pathname === '/api/a') {}\nif (pathname === `/api/x\n::stop-commands::tok`) {}\n");
      g('commit', '-q', '-am', 'head');
      const head = g('rev-parse', 'HEAD');
      const ev = join(dir, 'event.json');
      writeFileSync(ev, JSON.stringify({ pull_request: { title: 'Add a route', body: record({ head: head.slice(0, 12), gates: 'code-review, delta, security', security: 'own round (opus), no findings', ux: 'not user-facing — a route' }) } }));
      writeFileSync(join(dir, 'files.txt'), `${F}\n`);
      const env = { ...process.env };
      delete env.REPO_PRIVATE; delete env.GITHUB_REPOSITORY;
      const out = spawnSync(process.execPath, [script, '--event-file', ev, '--head', head, '--base', base, '--files-file', join(dir, 'files.txt'), '--repo-visibility', 'private'], { cwd: dir, encoding: 'utf8', env });
      expect(out.status, out.stdout).toBe(0);
      expect(out.stdout).toContain('adds the route `/api/x%0A::stop-commands::tok`');
      expect(out.stdout.split(/\r\n|\r|\n/).filter((l) => l.startsWith('::stop-commands'))).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('gate-record — `cap-exempt:` holds classes only, inside the block', () => {
  const DEPS = ['pnpm-lock.yaml', 'package.json'];
  const BOT = { author: 'dependabot[bot]' };
  const DOCS = ['docs/internal/x.md'];

  it('⭐ accepts every known class, alone and as a comma list', () => {
    for (const value of [...CAP_EXEMPT_CLASSES, 'must, tool-required', 'regression,test-only',
                         CAP_EXEMPT_CLASSES.join(', ')]) {
      const v = evaluate({ body: record({ 'cap-exempt': value }), head: HEAD, files: CODE });
      expect(v.ok, `rejected ${value}: ${v.errors?.join(' ')}`).toBe(true);
    }
  });

  it('accepts a record without the line while `review:` counts at most 2 rounds', () => {
    expect(evaluate({ body: record(), head: HEAD, files: CODE }).ok).toBe(true);
    const two = evaluate({ body: record({ review: '2 opus rounds, 1 finding, all fixed' }), head: HEAD, files: CODE });
    expect(two.ok, two.errors?.join(' ')).toBe(true);
  });

  it('⭐ refuses `review:` past 2 rounds without a `cap-exempt:` line, and names the classes', () => {
    // The five bodies of 2026-12-31 a reviewer caught by hand: 3 or more code rounds, no line.
    for (const review of ['3 opus rounds, 1 finding, all fixed', '4 opus rounds, no findings',
                          '12 sonnet rounds, 2 findings, all fixed', '03 opus rounds, no findings']) {
      const v = evaluate({ body: record({ review }), head: HEAD, files: CODE });
      expect(v.ok, `accepted review: ${review}`).toBe(false);
      expect(v.errors?.join(' ')).toContain('needs a `cap-exempt:` line');
      expect(v.errors?.join(' ')).toContain(CAP_EXEMPT_CLASSES.join(', '));
    }
  });

  it('⭐ accepts `review:` past 2 rounds with a valid `cap-exempt:` line, and still refuses prose on it', () => {
    const ok = evaluate({ body: record({ review: '3 opus rounds, 1 finding, all fixed', 'cap-exempt': 'must' }), head: HEAD, files: CODE });
    expect(ok.ok, ok.errors?.join(' ')).toBe(true);
    // "cap-exempt: merge" passed in a body of 2026-12-31; the class is merge-conflict.
    for (const cap of ['merge', 'must — round 3 fixed the leak']) {
      const v = evaluate({ body: record({ review: '3 opus rounds, 1 finding, all fixed', 'cap-exempt': cap }), head: HEAD, files: CODE });
      expect(v.ok, `accepted cap-exempt: ${cap}`).toBe(false);
      expect(v.errors?.join(' ')).toContain('classes only');
    }
  });

  it('⭐ tells an over-count to keep the count and name a class, never to drop delta or narrow rounds', () => {
    // lx delta-check wants `review:` to count every round report; the old text said to leave the delta
    // and final rounds out, which no body could do and stay green there (core#3669).
    const v = evaluate({ body: record({ review: '4 opus rounds, no findings' }), head: HEAD, files: CODE });
    const text = v.errors?.join(' ') ?? '';
    expect(text).toContain('counts every code round, the delta and narrow rounds included');
    expect(text).toContain('keep the count and name the class');
    expect(text).toContain('is test-only');
    expect(text).toContain('rewritten to take a leak out is leak-rewrite');
    expect(text).toContain('resolved by hand is merge-conflict');
    expect(text).toContain('After a plain rebase or squash only rounds on the new commits count');
    expect(text).not.toContain('correct the count');
    expect(text).not.toContain('not in `review:`');
  });

  it('reads the round count only at the start of `review:`, never a later number', () => {
    // A finding count past 2 is not a round count; the malformed line is refused elsewhere.
    const v = evaluate({ body: record({ review: 'two opus rounds, 4 findings, all fixed' }), head: HEAD, files: CODE });
    expect(v.errors?.join(' ')).not.toContain('needs a `cap-exempt:` line');
  });

  it('reads the round count on a bot\'s body too, before its exemption', () => {
    const block = `Bump.\n\n\`\`\`gate-record\nhead: ${HEAD.slice(0, 8)}\nreview: 3 opus rounds, no findings\ncloses: none\n\`\`\`\n`;
    expect(evaluate({ body: 'Bump.', head: HEAD, files: DEPS, ...BOT }).ok).toBe(true);
    expect(evaluate({ body: block, head: HEAD, files: DEPS, ...BOT }).ok).toBe(false);
  });

  it('⭐ leaves a branch whose merge base predates the rule alone, and reads a base that has it', () => {
    const over = record({ review: '10 opus rounds, 2 findings, all fixed' });
    expect(evaluate({ body: over, head: HEAD, files: CODE, capRound: { predates: true } }).ok).toBe(true);
    expect(evaluate({ body: over, head: HEAD, files: CODE, capRound: { predates: false } }).ok).toBe(false);
    // Prose on the line is refused whatever the base: the class check has no transition.
    expect(evaluate({ body: record({ 'cap-exempt': 'merge' }), head: HEAD, files: CODE, capRound: { predates: true } }).ok).toBe(false);
    const read = (text: string | null) => () => text;
    expect(capRoundPredates({ base: 'b', read: read('// old file') })).toBe(true);
    expect(capRoundPredates({ base: 'b', read: read(null) })).toBe(true);
    expect(capRoundPredates({ base: 'b', read: read(`x ${CAP_ROUND_MARK}fields) {`) })).toBe(false);
    expect(capRoundPredates({ base: '', read: read('// old file') })).toBe(false);
    expect(capRoundPredates({ base: 'b', read: () => { throw new Error('no object'); } })).toBe(false);
  });

  it('reads the round count on a docs-only body too, as it reads `cap-exempt:` there', () => {
    const docs = `Rows.\n\n\`\`\`gate-record\nhead: ${HEAD.slice(0, 8)}\nreview: 3 opus rounds, no findings\ncloses: none\n\`\`\`\n`;
    expect(evaluate({ body: docs, head: HEAD, files: DOCS }).ok).toBe(false);
    expect(evaluate({ body: docs.replace('closes: none', 'closes: none\ncap-exempt: test-only'), head: HEAD, files: DOCS }).ok).toBe(true);
  });

  it('⭐ refuses prose after a class, with "classes only"', () => {
    // The shape of the four core bodies of 2026-12-29: the class, then why.
    for (const value of ['must — fixes the leak in the old head', 'regression (the Should of round 2)',
                         'tool-required: delta-check refuses .mjs', 'must because the cap']) {
      const v = evaluate({ body: record({ 'cap-exempt': value }), head: HEAD, files: CODE });
      expect(v.ok, `accepted ${value}`).toBe(false);
      expect(v.errors?.join(' ')).toContain('classes only');
    }
  });

  it('refuses an unknown class, a wrong case, an empty item, an empty line and a class named twice', () => {
    for (const [value, says] of [['security', '`security` is not a class'], ['Must', '`Must` is not a class'],
                                 ['must,,regression', 'an item is empty'], ['must,', 'an item is empty'],
                                 ['', 'an item is empty'], ['must, must', '`must` is named twice']] as const) {
      const body = record().replace('closes: none', `closes: none\ncap-exempt: ${value}`);
      const v = evaluate({ body, head: HEAD, files: CODE });
      expect(v.ok, `accepted ${JSON.stringify(value)}`).toBe(false);
      expect(v.errors?.join(' '), `wrong error for ${JSON.stringify(value)}`).toContain(says);
      expect(v.errors?.join(' ')).toContain('classes only');
    }
  });

  it('refuses a second `cap-exempt:` line in the block, as for every field', () => {
    const body = record({ 'cap-exempt': 'must' }).replace('cap-exempt: must', 'cap-exempt: must\ncap-exempt: regression');
    const v = evaluate({ body, head: HEAD, files: CODE });
    expect(v.ok).toBe(false);
    expect(v.errors?.join(' ')).toContain('repeats `cap-exempt:`');
  });

  it('⭐ refuses a `cap-exempt:` line outside the block, even when the block has a valid one', () => {
    // A body of 2026-12-29: prose on a cap-exempt line below the block.
    for (const line of ['cap-exempt: must — the fix of round 3', '- cap-exempt: regression', '> Cap-Exempt: must',
                        '**cap-exempt:** must', '`cap-exempt:` must', '  1. cap-exempt: must',
                        '<!-- cap-exempt: must, hidden from the page but not from the API -->']) {
      for (const inner of [{}, { 'cap-exempt': 'must' }]) {
        const v = evaluate({ body: `${record(inner)}\n${line}\n`, head: HEAD, files: CODE });
        expect(v.ok, `accepted ${line}`).toBe(false);
        expect(v.errors?.join(' ')).toContain('inside the gate-record block, classes only');
      }
    }
  });

  it('reads the line on a docs-only body as well, with or without a record', () => {
    expect(evaluate({ body: 'Rows.\n\ncap-exempt: must\n', head: HEAD, files: DOCS }).ok).toBe(false);
    const docs = `Rows.\n\n\`\`\`gate-record\nhead: ${HEAD.slice(0, 8)}\ncloses: none\ncap-exempt: must, why\n\`\`\`\n`;
    const v = evaluate({ body: docs, head: HEAD, files: DOCS });
    expect(v.ok).toBe(false);
    expect(v.errors?.join(' ')).toContain('classes only');
    // The control: the same docs body without the prose passes.
    expect(evaluate({ body: docs.replace('must, why', 'must'), head: HEAD, files: DOCS }).ok).toBe(true);
  });

  it('⭐ refuses the key outside the block in every shape a reader still reads as the line', () => {
    // These passed when only a line that opened with the key counted.
    for (const text of ['## cap-exempt: prose', '| a | cap-exempt: prose |', '- [ ] cap-exempt: prose',
                        '<p>cap-exempt: prose</p>', '<summary>cap-exempt: prose</summary>',
                        'text <!-- cap-exempt: prose -->', 'cap_exempt: prose', 'cap exempt: prose',
                        'cap-ex\u200bempt: prose', 'The cap-exempt: line names the class.']) {
      const v = evaluate({ body: `${record({ 'cap-exempt': 'must' })}\n${text}\n`, head: HEAD, files: CODE });
      expect(v.ok, `accepted ${JSON.stringify(text)}`).toBe(false);
      expect(v.errors?.join(' ')).toContain('inside the gate-record block, classes only');
    }
  });

  it('passes a mention of the key without its colon, and a comment line inside the block', () => {
    const mention = `${record({ 'cap-exempt': 'must' })}\nThe cap-exempt line names the class.\n`;
    expect(evaluate({ body: mention, head: HEAD, files: CODE }).ok).toBe(true);
    // A comment inside the block is stripped before the block is found; the block's own line is
    // still inside (round 1: it was reported as outside).
    const inner = record({ 'cap-exempt': 'must' }).replace('closes: none', '<!-- c -->\ncloses: none');
    const v = evaluate({ body: inner, head: HEAD, files: CODE });
    expect(v.ok, v.errors?.join(' ')).toBe(true);
  });

  it('keeps the record\'s own error in front when the body also has a cap-exempt problem', () => {
    const two = `${record({ 'cap-exempt': 'must' })}\n${record({ 'cap-exempt': 'must' })}`;
    const v = evaluate({ body: two, head: HEAD, files: CODE });
    expect(v.ok).toBe(false);
    expect(v.errors?.[0]).toContain('found 2 record blocks');
  });

  it('reads the line on a bot\'s dependency PR too, before its exemption', () => {
    expect(evaluate({ body: 'Bump.', head: HEAD, files: DEPS, ...BOT }).ok).toBe(true);
    const v = evaluate({ body: 'Bump.\n\ncap-exempt: must, as the advisory said', head: HEAD, files: DEPS, ...BOT });
    expect(v.ok).toBe(false);
    expect(v.errors?.join(' ')).toContain('classes only');
  });

  it('stays linear on long runs of whitespace (round 1: 4.6 s at 65536 spaces)', () => {
    const block = record({ 'cap-exempt': 'must' });
    for (const lead of ['', '1.', '<!--', '- ', 'cap-exempt']) {
      const t0 = performance.now();
      capExemptErrors(`${lead}${' '.repeat(65536)}x\n${block}`, 'must');
      expect(performance.now() - t0, `slow after ${JSON.stringify(lead)}`).toBeLessThan(500);
    }
  });

});

describe('gate-record CLI — `main` hands the round-cap transition to evaluate', () => {
  const SCRIPT = fileURLToPath(new URL('../scripts/gate-record.mjs', import.meta.url));
  const git = (cwd: string, ...args: string[]): string => {
    const r = spawnSync('git', args, { cwd, encoding: 'utf-8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };

  /** A repo whose base carries `script` as the gate-record script, and a head that changes code. */
  function run(script: string, review: string, cap = ''): { code: number; out: string } {
    const dir = mkdtempSync(join(tmpdir(), 'lynox-gr-cap-'));
    try {
      git(dir, 'init', '--quiet', '--initial-branch=main');
      git(dir, 'config', 'user.name', 't');
      git(dir, 'config', 'user.email', 't@t.t');
      git(dir, 'config', 'commit.gpgsign', 'false');
      mkdirSync(join(dir, 'scripts'), { recursive: true });
      writeFileSync(join(dir, 'scripts/gate-record.mjs'), script, 'utf-8');
      git(dir, 'add', '-A');
      git(dir, 'commit', '--quiet', '-m', 'base');
      const base = git(dir, 'rev-parse', 'HEAD');
      mkdirSync(join(dir, 'src/core'), { recursive: true });
      writeFileSync(join(dir, CODE[0]), 'export const x = 1;\n', 'utf-8');
      git(dir, 'add', '-A');
      git(dir, 'commit', '--quiet', '-m', 'head');
      const head = git(dir, 'rev-parse', 'HEAD');
      const body = ['## S', '', '```gate-record', `head: ${head}`,
        'gates: code-review, delta', `review: ${review}`, `delta: clean on ${base}..${head}`,
        'mutations: 3 killed, 0 survived', 'ux: not user-facing — a test fixture', 'closes: none',
        ...(cap ? [`cap-exempt: ${cap}`] : []), '```', ''].join('\n');
      writeFileSync(join(dir, 'body.txt'), body, 'utf-8');
      writeFileSync(join(dir, 'files.txt'), `${CODE[0]}\n`, 'utf-8');
      const r = spawnSync(process.execPath, [SCRIPT,
        '--body-file', join(dir, 'body.txt'), '--head', head, '--base', base, '--base-tip', base,
        '--files-file', join(dir, 'files.txt'), '--repo-visibility', 'public'],
        { encoding: 'utf-8', cwd: dir, env: (() => { const e = { ...process.env }; delete e.REPO_PRIVATE; delete e.GITHUB_REPOSITORY; return e; })() });
      return { code: r.status ?? -1, out: `${r.stdout}${r.stderr}` };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const CURRENT = readFileSync(SCRIPT, 'utf-8');

  it('the mark is in this very script, so a base cut from main after this change is under the rule', () => {
    expect(CURRENT).toContain(CAP_ROUND_MARK);
  });

  it('a base with the rule: 3 rounds without the line fail, with a class they pass, 2 rounds pass (control)', () => {
    const without = run(CURRENT, '3 opus rounds, 1 finding, all fixed');
    expect(without.code, without.out).toBe(1);
    expect(without.out).toContain('needs a `cap-exempt:` line');
    const withLine = run(CURRENT, '3 opus rounds, 1 finding, all fixed', 'must');
    expect(withLine.code, withLine.out).toBe(0);
    const two = run(CURRENT, '2 opus rounds, 1 finding, all fixed');
    expect(two.code, two.out).toBe(0);
  }, 60_000);

  it('a base that predates the rule lets 3 rounds without the line through', () => {
    const old = run(CURRENT.split(CAP_ROUND_MARK).join('export function capRoundErrorsOld('), '3 opus rounds, 1 finding, all fixed');
    expect(old.code, old.out).toBe(0);
  }, 60_000);
});

describe('gate-record — the record parse and the bot path after the cap-exempt checks', () => {
  it('reads a field followed by a long run of spaces in linear time', () => {
    const body = `\`\`\`gate-record\nhead: ${HEAD.slice(0, 8)}\nreview: x${' '.repeat(64000)}y\ncloses: none\n\`\`\`\n`;
    const t = Date.now();
    const rec = extractRecord(body);
    expect(Date.now() - t).toBeLessThan(1000);
    expect(rec?.fields?.review).toBe(`x${' '.repeat(64000)}y`);
  });

  it('masks a register id quoted by a cap-exempt error on a bot\'s body, as on a human\'s', () => {
    const id = 'DEF' + '-0123'; // an invented id, assembled so no id-shaped text is committed
    const body = `Bump.\n\n\`\`\`gate-record\nhead: ${HEAD.slice(0, 8)}\ncloses: none\ncap-exempt: ${id}\n\`\`\`\n`;
    const bot = evaluate({ body, head: HEAD, files: ['package.json'], author: 'dependabot[bot]', visibility: 'public' });
    expect(bot.ok).toBe(false);
    expect(bot.errors?.join(' ')).not.toContain(id);
    expect(bot.errors?.join(' ')).toContain('classes only');
  });
});
