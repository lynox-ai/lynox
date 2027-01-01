#!/usr/bin/env node
/**
 * Verify a pull request carries a gate record pinned to its CURRENT head.
 *
 * WHY THIS EXISTS. The merge rule in CLAUDE.md — every relevant gate ran, its
 * findings are fixed, a delta round on those fixes came back clean, CI is green
 * — was prose for four revisions and lost to the default every time. The failure
 * is never a refusal to run gates; it is the quiet substitution of "CI is green"
 * for "the gates ran", and its close cousin: the gates DID run, then three more
 * commits landed and nobody re-ran them.
 *
 * CI cannot judge whether a review was any good. It can enforce that a record
 * EXISTS and PINS THE EXACT HEAD SHA, which converts the second failure into a
 * hard stop and makes the first one a deliberate lie rather than an oversight.
 * Most of what follows is an attestation and is documented as one — but not all:
 * the gates a diff OWES are derived from the real file list, which is a fact this
 * check establishes on its own. (The line used to read "everything past
 * SHA-freshness is an attestation", which was never quite true.)
 *
 * NOT A SECURITY BOUNDARY. Anyone who can open a PR can write the block. The
 * point is friction in the right place and a durable record on the PR, not
 * defence against a hostile author.
 *
 * Usage:
 *   node scripts/gate-record.mjs --body-file <path> --head <sha> \
 *        --files-file <path> [--base <merge-base sha>] [--author <login>] [--repo-visibility public|private] \
 *        [--title-file <path>] [--commits-file <path>]
 *   `--base` is the PR's merge base; without it a diff with any non-doc, non-test file owes `ux:`
 *   unjudged (see `uxOwed`).
 *   In CI `--event-file <path>` replaces `--body-file`/`--title-file`. `--commits-file` holds
 *   `git log --format='%h%x1f%B%x1e' <base>..<head>`; its wording is warned about, never refused.
 *
 * ⚠ Without `--repo-visibility`, a LOCAL run resolves to `unknown` and is therefore judged as
 * PUBLIC — the strict case. In THIS repo that is also the right answer, so the flag only matters
 * to a preflight run against the private repo's copy of this check. The refusal says so.
 *
 * Exits 0 when the record is acceptable (or the PR is exempt), 1 otherwise, and 2 for a run it
 * cannot judge (`wrongRunErrors`: lynox-pro's checkout, or a local branch name as `--base`).
 */

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { proseOpenCountLines } from './guard-patterns/prose-open-count.mjs';
import { LEGAL_APPROVERS, approvedVerdict } from './guard-patterns/legal-sign-off.mjs';
import { proseWarnings } from './disclosure-vocabulary-scan.mjs';

/**
 * The token that opens the record block, assembled rather than written.
 *
 * This guard only ever reads a PR BODY, so it cannot literally match itself the
 * way a file-scanning guard can. Built from parts anyway, because the failure it
 * protects against is cheap to prevent and expensive to notice: the moment
 * someone adds a file-scanning sibling, a plaintext marker in this source turns
 * that sibling red against its own guard.
 */
const MARK = ['gate', 'record'].join('-');

/**
 * The message of a `::warning::` or `::error::` line, escaped the way GitHub's own toolkit does
 * it: `%`, CR and LF become `%25`, `%0D`, `%0A`. A message can quote text from the pull request
 * (a route path, a file name, git's stderr), and the runner reads a command at the start of every
 * line, a lone CR included. Unescaped, a route like `/api/x<LF>::stop-commands::t` would end the
 * annotation and start a command of its own. The annotation still shows `%0A` as a line break.
 * The older `##[cmd]` form is no concern here: the runner tries it only on a line that is not
 * already a `::` command.
 */
export function commandText(text) {
  return String(text).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
}

/**
 * Plain log text, one printed line per line of it, each behind the mark, so no line of a note
 * can begin with `::`. A plain line still meets the runner's older command form, `##[cmd]data`,
 * which it finds anywhere in a line, so `##[` is printed as `# #[`.
 */
export function logLines(text) {
  for (const line of String(text).split(/\r\n|\r|\n/)) console.log(`${MARK}: ${line.replace(/##\[/g, '# #[')}`);
}

/** Gate names the record may claim. An unknown name is a typo, not a new gate. */
const KNOWN_GATES = new Set(['code-review', 'security', 'delta', 'prd', 'staging-walk', 'legal']);

/**
 * Paths whose change ALWAYS requires the security gate: untrusted input,
 * permissions, secrets, the network edge, and the capability surface an agent
 * can reach (every module under `tools/builtin` is a thing the model can call).
 *
 * ⚠️ THIS IS A FLOOR, NOT A CLASSIFIER, and the difference is not academic. A
 * path map cannot see that a change opens a new trust boundary somewhere
 * ordinary: core#1099 added an LLM call that turns an excerpt of attacker-
 * influenceable text into a persisted, one-click-executable instruction — all
 * of it inside `src/core/agent.ts`, which is deliberately NOT listed here
 * because listing it would demand the gate on nearly every PR and teach people
 * to type the word without doing the work. Relevance is judged by the change's
 * AXIS; this list only catches the axes that happen to have a fixed address.
 *
 * ⚠️ A FLOOR IS ASYMMETRIC, and the integrations entry is here because it was
 * built symmetrically and failed in the direction that costs something. Too
 * NARROW is fail-open: the gate is not demanded, and whether it runs depends on
 * the author asking more of themselves than the tool does. Too BROAD costs one
 * gate run. So when in doubt this list reaches wider.
 *
 * That is why the entry below is the whole directory rather than a name
 * pattern. It used to be `/^src\/integrations\/.*\/(auth|oauth)/`, and the
 * numbers are the argument (core `d9fed2ac`, patterns executed against
 * `git ls-tree`, not read):
 *
 *   · it reached **2 of 72** non-test integration modules — `mail/auth/` and
 *     `mail/providers/oauth-gmail.ts` — and **0 of the 24** under
 *     `src/integrations/google/`, because the expression wants `auth` at the
 *     start of a path segment and that segment starts with `google-`;
 *   · the file that decides the SHAPE is `src/integrations/google/vault-keys.ts`,
 *     whose entire content is the vault slot name the Google OAuth tokens are
 *     stored under, imported by `engine.ts` and `google-auth.ts`. It contains
 *     neither `auth` nor `oauth` in its path. **No name pattern can see it**,
 *     and the next credential module named `broker-mode.ts` is the same story.
 *
 * ⚠️ FREQUENCY IS NOT WHAT DISTINGUISHES THIS FROM `src/core/agent.ts`, and an
 * earlier revision of this comment argued that it was. Measured over the last
 * 60 / 150 / 300 commits on main (squash-merge, so one commit is one PR):
 *
 *     src/integrations/   13 (21.7%)   21 (14.0%)   29 ( 9.7%)
 *     the old pattern      2 ( 3.3%)    5 ( 3.3%)    5 ( 1.7%)
 *     src/core/agent.ts    6 (10.0%)   19 (12.7%)   36 (12.0%)
 *
 * The two land in the same band, and over the widest window the new entry fires
 * LESS often than the file excluded for firing too often. So "it would be red on
 * nearly every PR" is neither the real reason `agent.ts` is off this list nor an
 * argument against this entry. What separates them is the AXIS: `agent.ts` is
 * where ordinary orchestration lives and a trust boundary opens there only
 * exceptionally (core#1099 is that exception, and it is recorded above precisely
 * because a path map could not have caught it). Everything under
 * `src/integrations/` talks to a third party on the user's behalf with the
 * user's credentials — that is a fixed address, which is exactly what this list
 * is for. Read the 21.7% as the recency-biased end of the range, not as the cost.
 */
export const SECURITY_PATHS = [
  /^src\/core\/data-boundary\.ts$/,
  /^src\/core\/output-guard\.ts$/,
  /^src\/core\/secret-store\.ts$/,
  /^src\/core\/migration-crypto\.ts$/,
  /^src\/core\/input-guard\.ts$/,
  /^src\/tools\/permission-guard\.ts$/,
  // The single exit every tool grant to a child agent passes through: the caller's
  // requested list, a role's own grant, and the parent set all meet here. Added
  // 2026-10-01, because it was NOT here while it was where a role's grant was decided
  // — a change confined to this file owed no security gate, and the change that made
  // that grant bind on every route in only owed one because it also touched
  // `src/tools/builtin/`. Cheap by the measure the note above uses: **1** of the last 300 commits on main
  // touched it, and 1 of the last 60, against 6 and 2 for `permission-guard.ts` beside
  // it. Over the whole history as of `da03ba5b` (1414 commits) it is 2 against 19 — the
  // ref belongs to the number, which is a count over a history that grows: it read 1415
  // one commit later, while a delta round was still checking this line.
  //
  // The first draft of this line said "2 of the last 300" and was wrong in its SET, not
  // its direction: `git log -n 300 <ref> -- <path>` applies the limit AFTER the path
  // filter, so it counts every commit that ever touched the file and the window is not
  // a window at all. The tell was that 60, 150 and 300 all printed the same number —
  // three windows agreeing looks like stability and is what a limit that never binds
  // looks like. Measured as ranges (`$(git rev-list -n N <ref> | tail -1)^..<ref>`).
  /^src\/tools\/resolve-tools\.ts$/,
  /^src\/tools\/builtin\//,
  /^src\/server\//,
  /^src\/integrations\//,
  // The web UI's own trust boundary. Every entry above is anchored at `^src/`, and the
  // second package carries real login code: the session cookie, link codes, magic links,
  // passkey and renew routes. `packages/web-ui/src/lib/server/auth.ts` owed only
  // code-review and delta until this was added (requiredGates at b58ba62b). The
  // DIRECTORY, not file names, for the reason the integrations note gives: public-paths.ts
  // and demo-mode.ts sit beside auth.ts and decide who gets in just as much. The account
  // settings directory is here because `account/mobile` hands an owner session a link
  // code that logs a device in as the owner, from under `routes/`, and the root page is
  // here because in demo mode it sets an owner session cookie for any visitor the rate
  // limiter lets through. Cheap by the measure
  // above: 1 of the last 60 and 7 of the last 300 commits on main touched these paths
  // (ranges, at b58ba62b).
  /^packages\/web-ui\/src\/lib\/server\//,
  /^packages\/web-ui\/src\/hooks\.server\.ts$/,
  /^packages\/web-ui\/src\/routes\/auth\//,
  /^packages\/web-ui\/src\/routes\/login\//,
  /^packages\/web-ui\/src\/routes\/logout\//,
  /^packages\/web-ui\/src\/routes\/\+page\.server\.ts$/,
  /^packages\/web-ui\/src\/routes\/app\/settings\/account\//,
];

/** A diff touching only these needs no record at all. */
/**
 * Texts that BIND a customer or are a statutory disclosure. In this repo that is one
 * file — but it is the file the managed DPA contractually points customers at, and it
 * lives in the PUBLIC repo, so a drift here is a published contradiction of a signed
 * document. Mirrors `LEGAL_PATHS` in the pro repo, where the rest of the set lives.
 *
 * ⚠️ Matched BEFORE the docs-only exemption below, and that is the whole point: this is
 * a `.md` file, so `DOC_ONLY` would otherwise wave it straight through.
 */
const LEGAL_PATHS = [
  /^SUBPROCESSORS\.md$/,
];

const DOC_ONLY = [/^docs\//, /\.md$/, /^\.github\/ISSUE_TEMPLATE\//, /^LICENSE$/];

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i]?.replace(/^--/, '');
    if (key) out[key] = argv[i + 1] ?? '';
  }
  return out;
}

/**
 * Pull the record out of a PR body.
 *
 * Returns `null` when there is no block. A body may hold at most one: two blocks
 * mean two claims, and picking either silently is how a stale one survives.
 */
export function extractRecord(body, mark = MARK) {
  // HTML comments come out FIRST. GitHub renders none of them, so a record
  // inside one is invisible to every human who opens the PR while satisfying
  // this check.
  //
  // Two details, both learned by getting them wrong:
  //   · The opener must START A LINE. Stripping any `<!--` anywhere ate a record
  //     that sat below prose mentioning `` `<!--` `` in inline code — a false red
  //     on a PR whose only crime was discussing this guard. Line-anchored is also
  //     what CommonMark treats as an HTML block, so it matches what GitHub hides.
  //   · An UNTERMINATED comment hides everything after it, to the end of the
  //     body. The first version only stripped well-formed pairs, so "forgot to
  //     close the comment" still bought a green tick over an invisible record —
  //     the exact hole the comment above claimed to close.
  const visible = body
    .replace(/^[ \t]*<!--[\s\S]*?-->/gm, '')
    .replace(/^[ \t]*<!--[\s\S]*$/m, '');
  // Both fences anchored to the start of a line, as a fenced block is defined.
  // `\r?` because GitHub's web editor writes CRLF: without it every PR body
  // authored in a browser went red with "no gate record" while showing one.
  const fence = new RegExp('^```' + mark + '[ \\t]*\\r?\\n([\\s\\S]*?)^```', 'gm');
  const found = [...visible.matchAll(fence)];
  if (found.length === 0) return null;
  if (found.length > 1) return { error: `found ${found.length} record blocks; a body may carry one` };

  // Every non-blank line in the block must parse, and no key may appear twice.
  //
  // The loop used to skip whatever it did not recognise, which turned the record
  // into a place where writing something and having nothing read it looked
  // identical to writing nothing. Two measured shapes, both green before this:
  //   · a second id wrapped onto a continuation line after `closes: <id>,` — that id was
  //     dropped, silently, by the guard whose entire purpose is to stop a datum
  //     from going missing;
  //   · a second `closes:` line below the first — the last one won, so a
  //     leftover `closes: none` could quietly overwrite a real answer.
  // That is the same reasoning the two-blocks rule above already states, one
  // level down: picking silently is how a stale claim survives.
  const fields = {};
  const junk = [];
  const dupes = [];
  for (const line of found[0][1].split('\n')) {
    if (!line.trim()) continue;
    // ⛔ LINEAR, and that is the point of the shape. The old `^\s*([a-z-]+)\s*:\s*(.*?)\s*$` let the
    // lazy value and the trailing `\s*` fight over every run of whitespace: `security: x` + 64000
    // spaces + `y` took 5.6 s, inside the body limit. Trimming first and taking the rest greedily
    // gives the same answer in one pass, with ONE deliberate difference: a CR or line separator
    // in the whitespace after the colon (`a:\rx`, `a: \rx`) used to be stepped over by `:\s*` and is now junk, like one
    // anywhere else in the value. That is the stricter side; the output is escaped by
    // `commandText` and `logLines` either way.
    const t = line.trim();
    const m = /^([a-z-]+)\s*:(.*)$/.exec(t);
    if (!m) { junk.push(t); continue; }
    if (Object.prototype.hasOwnProperty.call(fields, m[1])) dupes.push(m[1]);
    fields[m[1]] = m[2].trim();
  }
  if (dupes.length > 0) {
    return { error: `record repeats \`${dupes[0]}:\` — two values for one field, and the later one wins silently` };
  }
  if (junk.length > 0) {
    return {
      error: `record line \`${junk[0].slice(0, 60)}\` is not \`field: value\` — nothing reads it, ` +
        'so anything written there is lost. Keep the block to one field per line and put prose below it.',
    };
  }
  return { fields };
}

/**
 * Gates this diff requires, given the files it changes. `null` means exempt.
 *
 * An EMPTY list is not exempt. "No files changed" and "only documentation
 * changed" are different facts, and conflating them makes the check pass
 * whenever the file list fails to arrive — a wrong diff range, a cherry-pick
 * already in base, a shallow clone. A guard that opens when its input goes
 * missing is worse than no guard, because the tick still appears.
 */
/**
 * A name git printed C-QUOTED (`"…"`). The workflow lists files with `core.quotePath=false`, so a
 * name with a non-ASCII byte arrives as it is; a name with `"`, a backslash or a control character
 * is still quoted, and then no path rule can match it. It counts as a match for every path rule —
 * security and legal here, a user surface in `uxOwed` — so a name nobody can read does not open
 * a gate. Zero such files on main when this was written; that does not change the direction.
 */
export const isQuotedPath = (f) => f.startsWith('"');

export function requiredGates(files) {
  if (files.length === 0) return 'empty';
  // Legal texts are matched against the FULL file list, before the docs-only filter —
  // the subprocessor list is markdown and would otherwise be exempt as documentation.
  const legal = files.some((f) => isQuotedPath(f) || LEGAL_PATHS.some((p) => p.test(f)));
  const code = files.filter((f) => !DOC_ONLY.some((p) => p.test(f)));
  if (code.length === 0 && !legal) return null; // docs-only: exempt
  const gates = new Set();
  if (code.length > 0) { gates.add('code-review'); gates.add('delta'); }
  if (code.some((f) => isQuotedPath(f) || SECURITY_PATHS.some((p) => p.test(f)))) gates.add('security');
  if (legal) gates.add('legal');
  return gates;
}

/**
 * ── ux: what a user is left with ───────────────────────────────────────────────
 *
 * Every PR that changes code carries a `ux:` line. Security had a lane, a refuter and a line in
 * this record; how a flow FEELS had none, and a lock decided in half an hour was checked only for
 * whether the old path still worked technically. A voice with a gate wins against one without.
 *
 * Three answers, decided by the ux lane (2026-10-26):
 *   · `ux: reviewed U-NNN` — the ux lane looked at it before the merge; `U-NNN` is an opaque
 *     number from its decisions file, the same in both repos and safe in a public body;
 *   · `ux: self — way out: <what the user can still do>` (or `Ausweg:`) — the author's own word,
 *     for a change near the user that leaves no new dead end. Naming the way out is the point:
 *     whoever cannot write it in one sentence owes a review;
 *   · `ux: not user-facing — <reason>`.
 *
 * The line itself is cheap and always owed. What this check DETECTS is narrower: whether the diff
 * owes a REVIEW, so that only `reviewed` will do. That is the case when a line the head ADDS
 * (one it has more often than the merge base), outside comments, tests and documentation:
 *   a) adds or reaches a refusal, a lock or a confirmation — a `*_REFUSAL(S)`/`*_REFUSED`
 *      constant, a call to `refuse…(` (a NEW call site of an old refusal is a new lock on a
 *      further path), a `Blocked:` or `Not allowed` text, an ask-the-user call, or a state the user has
 *      to see (`contained`, `awaiting_approval`, `private_only`). Import, re-export and type lines
 *      do not count, nor a name that only appears as a string (a registry entry);
 *   b) adds a page or a component the user walks through (a NEW file, see `UX_NEW_FLOW`);
 *   c) adds a user text that says what to do next — a new i18n key whose name reads like a
 *      refusal, an error, an empty state or a confirmation. A changed value of an existing key
 *      does not fire; that is what `self` is for — except under a key named `confirm`: what a
 *      confirmation says is what the user agrees to, so a new wording is a new consent.
 * Narrower cuts were measured against the ux lane's own marking of 61 matches and dropped (ux,
 * 2026-10-26): skipping a reworded `Blocked:` opening and the `halt` key name lost 4 of its 30
 * "needs a review" cases to remove 4 of its 31 "self would do". A cut that lets a real lock through
 * fails the wrong way; a later one is an entry in these tables, measured against a new marking.
 * What it costs, measured with this function over first-parent commits of main, every commit judged
 * as if its base already had the line: in core at `9348db5e`, 61 of the last 295 code PRs owe a
 * review (19 of the last 99); in pro at `85f29cdd`, 10 of the last 203. The ux lane's marking
 * judged only these matches, so it measures what the check asks for, not what it misses.
 * And it owes a review whenever it cannot read: no `--base`, no `--head`, a commit or object git
 * cannot open, a path git printed quoted. A miss here costs a review that should have happened;
 * an unreadable diff is not evidence that none was needed.
 *
 * What it cannot see, stated so nobody reads more into it: a lock tightened by editing only its
 * condition (`if (role !== 'owner')`); a refusal spelled otherwise (a German text, a
 * `ForbiddenError`); a line that starts as a comment, even with code after it or inside a
 * template literal the user reads; a confirmation whose key line
 * `UX_NEW_TEXT` does not read (an unquoted key, a comment after `{`, a call such as `t({`, a
 * plain string value) or whose text sits under another locale than `de:`/`en:`; and the part of a
 * confirmation entry after a line, at the key's indent or less, that starts with `}` or looks like
 * an entry opening (a flat file, a mixed indent, a template literal's line): a change there is seen
 * only where the line count credits an added line of it to the confirmation (the `inside` loop
 * below says when it does). A confirmation is a key naming `confirm`; consent text under another
 * key, reached through a constant, or written into markup is not one. Those stay the author's to
 * declare. And where it errs the other way, it asks for a review it did not need: a
 * renamed file reads as all-new lines, as does a re-indented one, the inner lines of a multi-line
 * import or type are read as sites, a confirmation entry that only changes its indent or layout
 * reads as reworded, and so does any later change in a file whose last confirmation entry has no
 * closing line below it.
 *
 * A confirmation entry (a key naming `confirm`) is compared as a block between the two ends, by
 * key, not line by line (`uxConfirmBlocks`): its wording is the consent, and a line count cannot
 * see a reworded line whose text also stands in another entry, or two entries swapping lines.
 * The line count is still read too, so the compare adds what it sees and loses nothing.
 *
 * Lines are compared as a MULTISET, read with `git cat-file`, never with `git diff`: a full diff
 * can run an author-chosen diff driver, which `--name-only` avoids for the file list and this
 * avoids for content. A moved line is not an addition; a duplicated one is.
 *
 * THE TRANSITION. A PR whose merge base predates this function owes no `ux:` line: it was opened
 * under a record that had none, and turning it red for that alone would punish work already in
 * flight. The test is whether this script AT THE MERGE BASE contains `UX_LINE_MARK`. Rebasing
 * onto main brings a branch under the rule; a base that cannot be read owes a review.
 */
/** a): what reads as a refusal, a lock, a confirmation or a state the user has to see. */
export const UX_REVIEW_SIGNALS = [
  ['a refusal', /\b[A-Z][A-Z0-9_]*_(?:REFUSALS?|REFUSED)\b|\brefuse\w*\s*\(|\bBlocked:|\bNot allowed\b/],
  ['a confirmation', /\b(?:askUser|ask_user|requestConfirmation|input_required|inputRequired)\b|\bconfirm\s*\(/],
  ['a state the user has to see', /\bcontained\b|\bawaiting_approval\b|\bprivate_only\b/],
];
/** c): a new i18n key (`'<key>': { de: …`) whose name reads like a refusal, error, empty state or confirmation. */
export const UX_KEY_NAME = /refus|denied|error|empty|confirm|lock|contain|not_allowed|halt|forbidden/i;
/** An i18n entry line: `'<key>': { de: …`, `{ en: …`, or `{` that opens a multi-line entry. */
export const UX_NEW_TEXT = /^\s*(['"])([\w.-]+)\1\s*:\s*\{\s*(?:(?:de|en)\s*:|$)/;
/** Bundles that are JSON: compared as parsed key paths, since a leaf name repeats across parents. */
export const UX_JSON_BUNDLE = /(?:^|\/)i18n\/[^/]+\.json$/;
/** a) does not count these: an import, a re-export, a type. */
const UX_NOT_A_SITE = /^\s*(?:import\b|export\s*(?:\*|\{[^}]*\})\s*from\b|(?:export\s+)?(?:type|interface)\s)/;
const UX_COMMENT = /^\s*(?:\/\/|\*|\/\*|#|<!--)/;

/** b): a NEW file here is a page or a component the user walks through. */
export const UX_NEW_FLOW = [
  /^packages\/web-ui\/src\/routes\/(?:.*\/)?\+(?:page|layout|error)\.svelte$/,
  /^packages\/web-ui\/src\/lib\/components\/.+\.svelte$/,
];

/** Tests are never what a user reads. Fixture directories are NOT here: demo data is shown to users. */
const UX_NOT_SHOWN = [/\.(?:test|spec)\.[cm]?[jt]sx?$/, /^tests\//];

/** This script's own path, read at the merge base for the transition. */
export const UX_SELF_PATH = 'scripts/gate-record.mjs';
export const UX_LINE_MARK = 'export function ' + 'uxOwed(';

/**
 * What this diff owes on the `ux:` line. `read(sha, path)` returns the text, `null` when the path
 * does not exist at that commit, and throws when it cannot tell (as for `legalPartsOwed`).
 *
 * @returns {{ line: boolean, review: boolean, why: string[], predates?: boolean }}
 *   `line`: a `ux:` line is owed at all; `review`: only `reviewed U-NNN` will do, for `why`.
 */
export function uxOwed({ files, base, head, read }) {
  const code = files.filter((f) => !DOC_ONLY.some((p) => p.test(f)));
  if (code.length === 0) return { line: false, review: false, why: [] };
  const review = (why) => ({ line: true, review: true, why: [why] });
  if (!base) return review(`without \`--base\` nothing can tell what ${code[0]} adds`);
  if (!head) return review('no `--head` to read the changed files at');
  const text = (sha, path) => {
    try { return { value: read(sha, path) }; } catch (e) {
      return { error: `cannot read ${path} at ${sha.slice(0, 12)}: ${e instanceof Error ? e.message : String(e)}` };
    }
  };
  const self = text(base, UX_SELF_PATH);
  if (self.error) return review(self.error);
  if (self.value === null || !self.value.includes(UX_LINE_MARK)) return { line: false, review: false, why: [], predates: true };
  const why = [];
  for (const f of code) {
    if (UX_NOT_SHOWN.some((p) => p.test(f))) continue;
    if (isQuotedPath(f)) return review(`${f} is a name git printed quoted, so it could not be read`);
    const b = text(base, f);
    const h = text(head, f);
    for (const side of [b, h]) if (side.error) return review(side.error);
    // At neither end: the name is not one git has at these commits, so the file was never read.
    if (b.value === null && h.value === null) return review(`${f} exists at neither the merge base nor the head, so it could not be read`);
    if (b.value === null && UX_NEW_FLOW.some((p) => p.test(f))) { why.push(`${f} is a new page or component`); continue; }
    const count = new Map();
    for (const l of (h.value ?? '').split('\n')) count.set(l, (count.get(l) ?? 0) + 1);
    for (const l of (b.value ?? '').split('\n')) count.set(l, (count.get(l) ?? 0) - 1);
    const added = [...count].filter(([l, n]) => n > 0 && !UX_COMMENT.test(l)).map(([l]) => l);
    const sites = added.filter((l) => !UX_NOT_A_SITE.test(l));
    // A refusal NAME that only appears quoted (`'FOO_REFUSAL'`) is a registry entry, not a site.
    // Only for that signal: a quoted `'input_required'` or `'contained'` IS the state being set.
    const unquoted = (l) => l.replace(/(['"`])[A-Za-z_]\w*\1/g, "''");
    const hit = UX_REVIEW_SIGNALS.find(([kind, re]) => sites.some((l) => re.test(kind === 'a refusal' ? unquoted(l) : l)));
    if (hit) { why.push(`${f} adds ${hit[0]}`); continue; }
    // c) counts a KEY the merge base does not have; a new value under an old key is `self` —
    // except a confirmation: its wording is what the user agrees to (ux, 2026-10-26).
    let keys;
    if (UX_JSON_BUNDLE.test(f)) {
      try { keys = uxJsonKeyChanges(b.value, h.value); } catch (e) {
        return review(`cannot parse ${f}: ${e instanceof Error ? e.message : String(e)}`);
      }
    } else {
      // Is the key in the base as a KEY, in either quote — not merely as a substring somewhere.
      const inBase = (k) => new RegExp(`(['"])${k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\1\\s*:`).test(b.value ?? '');
      const entries = added.map((l) => UX_NEW_TEXT.exec(l)).filter((m) => m !== null && UX_KEY_NAME.test(m[2]));
      // A confirmation is compared as a whole block per key, at both ends: an entry over several
      // lines changes in its `de:`/`en:` lines while its key line stays, and those lines can move
      // between entries without any line count going up.
      const bBlocks = uxConfirmBlocks(b.value);
      const hBlocks = uxConfirmBlocks(h.value);
      const reworded = [...hBlocks].filter(([k, v]) => bBlocks.has(k) && bBlocks.get(k) !== v).map(([k]) => k);
      // And, as before the block compare, every added line inside an open entry is credited to
      // that entry's key: where a block is cut short (a flat file, a mixed indent), this still
      // sees what it saw, so the two together never owe less than either alone.
      const inside = new Set();
      let open = null;
      const left = new Map(count);
      for (const l of (h.value ?? '').split('\n')) {
        const m = UX_NEW_TEXT.exec(l);
        if (m !== null && /\{\s*$/.test(l)) { open = m[2]; continue; }
        if (open !== null && /^\s*\}/.test(l)) { open = null; continue; }
        if (open !== null && (left.get(l) ?? 0) > 0 && !UX_COMMENT.test(l)) { inside.add(open); left.set(l, left.get(l) - 1); }
      }
      keys = {
        added: entries.filter((m) => !inBase(m[2])).map((m) => m[2]),
        changed: [...entries.filter((m) => inBase(m[2])).map((m) => m[2]), ...[...inside].filter(inBase), ...reworded],
      };
    }
    if (keys.added.some((k) => UX_KEY_NAME.test(k))) why.push(`${f} adds a user text that says what to do next`);
    else if (keys.changed.some((k) => /confirm/i.test(k))) why.push(`${f} changes what a confirmation asks the user to agree to`);
  }
  return { line: true, review: why.length > 0, why };
}

/**
 * Each confirmation entry of a source file (a `UX_NEW_TEXT` line whose key names `confirm`) with
 * its text, by key; the same key several times keeps every block, in order. A block runs from
 * the key line up to the next line, at the key line's indent or less (counted in characters, a
 * tab as one), that opens another entry, and it takes in a line starting with `}` at that indent
 * or less and ends there; with neither, it runs to the end of the file. So it holds nested
 * entries, a value that starts on the key line and goes on below, and the lines of a template
 * literal indented deeper than the key, or at any indent unless they start with `}` or look like
 * an entry opening. Lines are kept as they are, blank and comment-like ones too: inside a
 * template literal they are what the user reads, so a new indent counts as a change. A
 * confirmation inside another keeps its lines in its own block, and the outer block holds, where
 * they stood, a digest of that block (a line of the file that starts with `\0` gets one more, so
 * it never reads as a digest): every line is kept once, plus 65 characters for each nested entry,
 * so a file of deeply nested confirmations costs its length, not its length times its depth, and
 * the outer block still changes with what it holds, wherever that moves. `null` text (an absent
 * file) has none. Pure.
 *
 * @param {string|null} text
 * @returns {Map<string, string>}
 */
export function uxConfirmBlocks(text) {
  const out = new Map();
  const indent = (l) => /^\s*/.exec(l)[0].length;
  // The open entries, innermost last; their indents rise, so a line that ends one also ends
  // every entry inside it, and a line that ends none ends nothing further out.
  const open = [];
  // An entry's text goes into its own block; the entry that holds it gets, where it stood, a
  // digest of it, filled in when it ends (always before the entry around it).
  const end = (e) => {
    const text = e.body.join('\n');
    out.get(e.key)[e.slot] = text;
    if (e.outer !== null) e.outer.body[e.held] = `\0${createHash('sha256').update(text).digest('hex')}`;
  };
  for (const l of (text ?? '').split('\n')) {
    const t = l.trim();
    const at = t === '' ? Infinity : indent(l);
    if (t.startsWith('}')) {
      const ended = [];
      while (open.length > 0 && at <= open[open.length - 1].at) ended.push(open.pop());
      if (ended.length > 0) ended[0].body.push(l);
      else if (open.length > 0) open[open.length - 1].body.push(l);
      for (const e of ended) end(e);
      continue;
    }
    const m = UX_NEW_TEXT.exec(l);
    if (m !== null) while (open.length > 0 && at <= open[open.length - 1].at) end(open.pop());
    const outer = open.length > 0 ? open[open.length - 1] : null;
    if (m === null || !/confirm/i.test(m[2])) {
      // A line that starts like a digest gets one more \0, so it never reads as one.
      if (outer !== null) outer.body.push(l.startsWith('\0') ? `\0${l}` : l);
      continue;
    }
    if (!out.has(m[2])) out.set(m[2], []);
    const held = outer === null ? -1 : outer.body.push('') - 1;
    open.push({ key: m[2], at, body: [l], slot: out.get(m[2]).push('') - 1, outer, held });
  }
  while (open.length > 0) end(open.pop());
  return new Map([...out].map(([k, v]) => [k, JSON.stringify(v)]));
}

/**
 * Key paths of a JSON bundle that are new at the head, and those whose value changed. `null` text
 * is an absent file (no keys). Throws on JSON it cannot parse — the caller owes a review then.
 */
export function uxJsonKeyChanges(baseText, headText) {
  const flat = (text) => {
    const out = new Map();
    const walk = (v, path) => {
      if (v !== null && typeof v === 'object' && !Array.isArray(v)) for (const [k, x] of Object.entries(v)) walk(x, path ? `${path}.${k}` : k);
      else out.set(path, JSON.stringify(v));
    };
    if (text !== null) walk(JSON.parse(text), '');
    return out;
  };
  const b = flat(baseText);
  const h = flat(headText);
  const added = [...h.keys()].filter((k) => !b.has(k));
  const changed = [...h.keys()].filter((k) => b.has(k) && b.get(k) !== h.get(k));
  return { added, changed };
}

/** Values that fill a slot without answering it. */
const UX_PLACEHOLDER = /^(?:<[^>]*>|none|n\/?a|not applicable|tbd|todo|-+|\?+|yes|no|nope|ok|lgtm|skip(?:ped)?|[.…\s]+)\.*$/i;
/** `reviewed U-NNN`: the ux lane's decision number. Tightening or widening the form is this line. */
export const UX_REVIEWED = /^reviewed[ \u00a0]U-\d{3,}$/;
/** A public record names no private place, in a reason or a way out. */
const UX_PRIVATE_PLACE = /docs\/internal|lynox-plans|(?<![\w.-])lynox-pro\b|(?<![\w-])pro\/(?:docs|packages|scripts)\b|~\/(?!\.lynox\/)|(?<!\.[a-z]{2,24})\/home\/|(?<!\.[a-z]{2,24})\/Users\//i;
const UX_SEP = /^(?:—|–|-{1,2}|:|because\b)\s*(.*)$/i;

/**
 * What is wrong with the record's `ux:` line, as messages. Pure.
 *
 * @param {string|undefined} raw  the field value, `undefined` when the line is absent
 * @param {{ line: boolean, review: boolean, why: string[] }} ux
 * @param {'public'|'private'|'unknown'} visibility
 */
export function uxErrors(raw, ux, visibility) {
  const why = ux.why.slice(0, 3).join('; ') + (ux.why.length > 3 ? `; and ${ux.why.length - 3} more` : '');
  const reviewOwed = () => [
    `this diff owes a ux REVIEW (${why}): write \`ux: reviewed U-<number>\` with the number the ux lane gives it.`,
    'Only a review answers this; if it is owed wrongly, the ux lane says so in the review.',
  ];
  if (raw === undefined) {
    if (!ux.line) return [];
    if (ux.review) return reviewOwed();
    return ['this diff changes code, so the record needs a `ux:` line: `ux: reviewed U-<number>`, '
      + '`ux: self — way out: <what the user can still do>`, or `ux: not user-facing — <reason>`.'];
  }
  const value = raw.trim();
  if (visibility !== 'private' && UX_PRIVATE_PLACE.test(value)) {
    return ['`ux:` names a private place, and this record is PUBLIC. Say it in words, or give the review number.'];
  }
  if (UX_REVIEWED.test(value)) return [];
  if (ux.review) return [`\`ux: ${value}\` does not answer it.`, ...reviewOwed()];
  // Any spelling of "not user-facing" is that answer, and owes its reason.
  const nuf = /^not[\s-]+user[\s-]*facing(?![\w-])\s*(.*)$/i.exec(value);
  if (nuf) {
    const reason = UX_SEP.exec(nuf[1])?.[1]?.trim() ?? '';
    if (reason.length < 3 || UX_PLACEHOLDER.test(reason)) {
      return [`\`ux: ${value}\` names no reason — write \`ux: not user-facing — <why no user meets this>\``];
    }
    return [];
  }
  const own = /^self(?![\w-])\s*(.*)$/i.exec(value);
  if (own) {
    const out = /^(?:way\s+out|ausweg)\s*:\s*(.*)$/i.exec(UX_SEP.exec(own[1])?.[1]?.trim() ?? '')?.[1]?.trim() ?? '';
    if (out.length < 3 || UX_PLACEHOLDER.test(out)) {
      return [`\`ux: ${value}\` names no way out — write \`ux: self — way out: <what the user can still do>\`; if you cannot say it in one sentence, the change owes a review`];
    }
    return [];
  }
  return [`\`ux: ${value}\` is not an answer — write \`ux: reviewed U-<number>\`, \`ux: self — way out: <…>\` or \`ux: not user-facing — <reason>\``];
}

/**
 * ── agent-awareness: does the agent know what this diff ships? ─────────────────
 *
 * A capability can reach a user before the agent knows it, and then the agent answers as if the
 * capability did not exist or points to the wrong place. So a diff that adds a TOOL, a
 * ROUTE or a UI PAGE says, on an `agent-awareness:` line, whether the agent was told:
 *   · `agent-awareness: updated <briefing|catalog|tool-text>` (more than one: `briefing, tool-text`);
 *   · `agent-awareness: not needed: <reason>`. The reason carries the trade-off: telling the agent
 *     about a capability can widen what an injected instruction reaches.
 * The German forms (`nachgeführt`, `Katalog`, `Tool-Text`, `bewusst nicht:`) are aliases.
 *
 * WARNING ONLY. A missing or malformed line prints a `::warning::` naming the trigger file, and
 * the check still passes. It becomes required only after two weeks of warnings have been counted
 * against false alarms, and only on the owner's word.
 *
 * What counts as "adds", each judged between the merge base and the head of the files the diff
 * touches, tests left out:
 *   · a TOOL: a tool name in `definition: { name: '<name>'` under src/ that none of the touched
 *     files had at the base. A new tool in an existing file counts; a tool moved or a file renamed
 *     does not, since the name was there before;
 *   · a ROUTE: a new `parseDynamicRoute('<role>', '<METHOD>', '<path>'` or `pathname === '/api/…'`
 *     under src/server/;
 *   · a UI PAGE: a `+page.svelte` under packages/web-ui/src/routes/ that the base does not have.
 */
const AA_TEST = [/\.(?:test|spec)\.[cm]?[jt]sx?$/, /^tests\//, /\/__tests__\//];
const AA_TOOL_FILE = /^src\/.+\.ts$/;
const AA_ROUTE_FILE = /^src\/server\/.+\.ts$/;
const AA_PAGE_FILE = /^packages\/web-ui\/src\/routes\/(?:.+\/)?\+page\.svelte$/;
const AA_TOOL = /definition:\s*\{\s*name:\s*(?:['"`]([A-Za-z0-9_-]+)['"`]|([A-Z][A-Z0-9_]*)\b)/g;
// Every way http-api.ts registers a route, keyed `METHOD path` (or the bare path for a
// `pathname ===` check), so a route that moves between styles stays quiet. Any quote: a path in
// backticks is keyed by its literal text, `${…}` included.
const AA_Q = '[\'"`]';
const AA_ROUTES = [
  new RegExp(`(?:parseDynamicRoute|addDynamic)\\(\\s*${AA_Q}[a-z]+${AA_Q}\\s*,\\s*${AA_Q}([A-Z]+)${AA_Q}\\s*,\\s*${AA_Q}([^'"\`]+)${AA_Q}`, 'g'),
  new RegExp(`addStatic\\(\\s*${AA_Q}[a-z]+${AA_Q}\\s*,\\s*${AA_Q}([A-Z]+) ([^'"\`]+)${AA_Q}`, 'g'),
  new RegExp(`addCpAdminRoute\\(\\s*${AA_Q}([A-Z]+) ([^'"\`]+)${AA_Q}`, 'g'),
  new RegExp(`pathname\\s*===\\s*${AA_Q}(\\/api\\/[^'"\`]+)${AA_Q}`, 'g'),
];

function aaToolNames(text) {
  // A literal name, or the constant that holds it (`name: FAIL_STEP_TOOL_NAME`), keyed by its text.
  return new Set([...String(text ?? '').matchAll(AA_TOOL)].map((m) => m[1] ?? m[2]));
}

function aaRoutes(text) {
  const out = new Set();
  for (const re of AA_ROUTES) for (const m of String(text ?? '').matchAll(re)) out.add(m.slice(1).join(' '));
  return out;
}

/**
 * What this diff adds that the agent may need to know. `read(sha, path)` as for `uxOwed`.
 *
 * @returns {{ adds: string[], unjudged?: string }} `adds`: one entry per tool, route or page, each
 *   naming its file; `unjudged`: why nothing could be judged (no base, a file that cannot be read).
 */
export function agentAwarenessOwed({ files, base, head, read }) {
  // A name git printed quoted cannot be read, but it hides nothing else: the other files are still
  // judged, and the note is raised only when the quoted name itself could be a trigger file.
  const isTrigger = (f) => AA_TOOL_FILE.test(f) || AA_ROUTE_FILE.test(f) || AA_PAGE_FILE.test(f);
  const quoted = files.filter((f) => isQuotedPath(f)).find((f) => isTrigger(f.slice(1, -1)));
  const note = quoted ? { unjudged: `${quoted} is a name git printed quoted, so it could not be read` } : {};
  const code = files.filter((f) => !isQuotedPath(f) && !AA_TEST.some((p) => p.test(f)));
  const relevant = code.filter(isTrigger);
  if (relevant.length === 0) return { adds: [], ...note };
  if (!base || !head) return { adds: [], unjudged: `without \`--base\` and \`--head\` nothing can tell what ${relevant[0]} adds` };
  const at = {};
  for (const f of relevant) {
    try {
      at[f] = { base: read(base, f), head: read(head, f) };
    } catch (e) {
      return { adds: [], unjudged: `cannot read ${f}: ${e instanceof Error ? e.message : String(e)}` };
    }
  }
  const adds = [];
  // Names are compared across ALL touched files, so a tool or route that only moved between
  // files is not new.
  for (const [kind, fileRe, names] of [['tool', AA_TOOL_FILE, aaToolNames], ['route', AA_ROUTE_FILE, aaRoutes]]) {
    const files = relevant.filter((f) => fileRe.test(f));
    const before = new Set(files.flatMap((f) => [...names(at[f].base)]));
    for (const f of files) {
      for (const n of names(at[f].head)) {
        if (!before.has(n)) { adds.push(`${f} adds the ${kind} \`${n}\``); before.add(n); }
      }
    }
  }
  for (const f of relevant.filter((p) => AA_PAGE_FILE.test(p))) {
    if (at[f].base === null && at[f].head !== null) adds.push(`${f} adds a UI page`);
  }
  return { adds, ...note };
}

const AA_KINDS = new Map([
  ['briefing', 'briefing'], ['catalog', 'catalog'], ['katalog', 'catalog'], ['tool-text', 'tool-text'],
]);

/**
 * What is wrong with the `agent-awareness:` line, as WARNINGS. Pure.
 * @param {string | undefined} raw the field's value, `undefined` when the record has no such line
 * @param {{ adds: string[], unjudged?: string }} owed
 */
export function agentAwarenessWarnings(raw, owed) {
  const value = raw === undefined ? undefined : String(raw).trim();
  const forms = '`agent-awareness: updated <briefing|catalog|tool-text>` or `agent-awareness: not needed: <reason>`';
  const out = [];
  if (value === undefined || value === '') {
    if (owed.adds.length > 0) {
      out.push(`agent-awareness: ${owed.adds.join('; ')}. Say whether the agent was told: ${forms} (a warning for now, not yet required).`);
    }
    return out;
  }
  const updated = /^(?:updated|nachgeführt|nachgefuehrt)\s+(.+)$/i.exec(value);
  if (updated) {
    const parts = updated[1].split(/\s*(?:,|\+|\band\b|\bund\b)\s*/i).filter(Boolean);
    const bad = parts.filter((p) => !AA_KINDS.has(p.toLowerCase()));
    if (parts.length > 0 && bad.length === 0) return out;
    return [`\`agent-awareness: ${value}\` names ${bad.length ? `\`${bad.join(', ')}\`, which is not one of briefing, catalog, tool-text` : 'no kind (briefing, catalog or tool-text)'}. Write ${forms}.`];
  }
  // `:`, or the dash the `ux:` line teaches (`not user-facing — <reason>`).
  const notNeeded = /^(?:not needed|bewusst nicht)\s*(?::|—|–|-)\s*(.*)$/i.exec(value);
  if (notNeeded) {
    if (notNeeded[1].trim().length > 0) return out;
    return [`\`agent-awareness: ${value}\` names no reason. Write \`agent-awareness: not needed: <why the agent need not know>\`.`];
  }
  return [`\`agent-awareness: ${value}\` is not one of the two forms. Write ${forms}.`];
}

/**
 * The ONE place the `review:` format is written down for a human.
 *
 * ⚠ Four copies of it once existed — these two messages, the PR template's skeleton and the
 * template's field description — and three were wrong in the same way: the plural marker sat
 * OUTSIDE the angle brackets, so an author who substituted every slot correctly still produced
 * a line the grammar refuses. They agreed with each other, which is not the same as being
 * right. Both messages now read this constant and the template is held to it by a test.
 *
 * ⚠ This file deliberately contains NO example of the refused form, not even as history. A test
 * sweeps the template and this script for it, and a sweep with an exception is a sweep somebody
 * will widen. The story is told in `tests/gate-record.test.ts`, where prose describing a defect
 * belongs and where nothing copies from.
 *
 * The plural lives INSIDE a slot on purpose: the skeleton has to stay refused while
 * unsubstituted (an attestation must not be pre-answered) and be valid once filled.
 */
export const REVIEW_FORMAT = '<n> <model> <round|rounds>, <result>';

/**
 * roundResultErrors — the RESULT half of a round field, as a pure function.
 *
 * WHY IT IS ITS OWN FUNCTION. `review:` was the first field to demand what a round FOUND, and
 * the `security` gate is getting the same demand. The two differ in their HEAD —
 * `<n> <model> <round|rounds>` against an origin vocabulary — and agree completely on their TAIL:
 * `no findings`, or `<N> findings` followed by `all fixed` or counts that sum to N. Copying
 * that tail would produce two grammars that drift, and the copy nobody tests is the one that
 * drifts first. Naming it once means the mutants that witness it keep witnessing it for every
 * caller, instead of witnessing one caller's copy of it.
 *
 * `quoted` is what a message should cite — e.g. `review: 1 opus round, 2 findings` — so the
 * error names the field the author actually wrote rather than this function's idea of it.
 *
 * ⚠ PURE on purpose: strings in, messages out, nothing touched. That is what makes it testable
 * DIRECTLY instead of through a caller, and the difference is not cosmetic — a test that drives
 * it through `evaluate` witnesses one caller's WIRING, not the grammar. Both assertions are
 * worth having and they are not the same one, so the tests carry both.
 */
export function roundResultErrors(result, quoted) {
  // ⛔ Loud about a missing `quoted`, and that is the point of the check rather than a formality:
  // without it the three interpolating messages read `\`undefined\` — the result must read …`,
  // which is plausible enough to ship and names no field at all. The whole reason this function
  // takes the citation as an argument is that a SECOND caller is coming; the failure mode of
  // forgetting it is a message that looks right, so it has to be the failure mode that shouts.
  if (typeof quoted !== 'string' || quoted === '') {
    throw new TypeError('roundResultErrors needs `quoted`: the field text a message should cite.');
  }
  const errors = [];
  // ⭐ A form with NO count, because THIS repo is public: how many findings are still open is a
  // fact that lives in the private register row, not in a body anyone can read. Accepted
  // everywhere — it says less, and saying less is never the failure this record guards against —
  // but it is only REQUIRED where `repoVisibility` says the record becomes public.
  if (/^findings\s+filed\s+privately$/i.test(result)) {
    // Nothing to reconcile, and deliberately nothing to count.
  } else if (/^no\s+findings$/i.test(result)) {
    // Nothing to reconcile.
  } else if (/^0\s+findings\b/i.test(result)) {
    // One canonical spelling, or a synonym list grows and the field stops being checkable.
    errors.push('write `no findings` rather than `0 findings` — one spelling, so this stays checkable.');
  } else {
    const head = /^(\d+)\s+findings?\s*,\s*(.+)$/i.exec(result);
    if (!head) {
      errors.push(
        `\`${quoted}\` — the result must read \`no findings\` or \`<N> findings, <breakdown>\`,`,
        'where the breakdown is `all fixed` or counts that sum to N: `3 fixed`, `2 fixed, 1 filed`,',
        '`3 fixed, 1 filed, 1 refuted`. A finding is fixed here, filed as a row, or refuted on inspection.',
      );
    } else {
      const total = Number(head[1]);
      const breakdown = head[2].trim();
      // ⚠ No `total < 1` branch here, and that is measured rather than an oversight: the
      // `0 findings` check above matches `0 findings, …` too, so every N = 0 shape is already
      // answered with the one hint that is right for it ("write `no findings`"). A guard that
      // cannot fire is a reader's false confidence — and worse here, because it would look
      // like the arithmetic covered a case the spelling check already owns.
      if (/^all\s+fixed$/i.test(breakdown)) {
        // `all` needs no arithmetic; it means N.
      } else {
        // ⭐ The arithmetic is the point: a field that only has to LOOK right is a form, a
        // field whose numbers must add up is a claim somebody can be wrong about. Both
        // directions are errors — under-counting hides a finding nobody accounted for, and
        // over-counting means the same finding was counted twice.
        const KINDS = ['fixed', 'filed', 'refuted'];
        const parts = breakdown.split(',').map((x) => x.trim()).filter(Boolean);
        const seen = new Map();
        let bad = null;
        for (const part of parts) {
          const pm = /^(\d+)\s+([a-z]+)$/i.exec(part);
          if (!pm || !KINDS.includes(pm[2].toLowerCase())) { bad = part; break; }
          const kind = pm[2].toLowerCase();
          if (seen.has(kind)) { bad = part; break; }
          seen.set(kind, Number(pm[1]));
        }
        if (bad !== null) {
          errors.push(
            `\`${quoted}\` — \`${bad}\` is not \`<n> fixed|filed|refuted\`, or repeats a kind.`,
            'A finding is fixed in this diff, filed as a register row, or refuted on inspection.',
          );
        } else {
          const sum = [...seen.values()].reduce((a, b) => a + b, 0);
          if (sum !== total) {
            errors.push(
              `\`${quoted}\` does not add up — the breakdown sums to ${String(sum)}, not ${String(total)}.`,
              'Every finding is fixed here, filed as a register row, or refuted on inspection;',
              `${sum < total ? 'a missing one is a finding nobody accounted for' : 'an extra one means a finding was counted twice'}.`,
            );
          }
        }
      }
    }
  }
  return errors;
}

/**
 * The whole verdict, as data. Kept pure so the tests drive THIS rather than a
 * shell wrapper around it — a guard whose logic is only reachable through
 * `process.exit` is a guard nobody can characterise.
 */
/**
 * repoVisibility — is the repo this record gets PUBLISHED in public?
 *
 * WHY THIS EXISTS, and it is not a refinement of the fields: the `review:` and `security:`
 * evidence lines were designed in the PRIVATE repo, where `2 findings, 0 fixed, 2 filed` is a
 * useful, checkable sentence. **Nobody asked what that sentence means HERE.** This repo is
 * public, and the standing rule is that a security finding which is not yet closed must not be
 * named in public text — NOT EVEN ITS EXISTENCE. A `filed` count in a public body is that
 * existence,
 * stated in a number, and `gate-record` was the thing REQUIRING it. The grammar is innocent; the
 * SCOPE was the gap. The owner decided the number stays out of the public body and lives in the
 * private register row.
 *
 * ⚠ AND NO OTHER GUARD IN THIS REPO READS A PR BODY — measured, not assumed. `public-repo-guard.sh`
 * is here and does a lot: it scans the tracked TREE for internal infra, hostnames and
 * doubled-bracket cross-references, and COMMIT MESSAGES for third-party names. Its `check-meta`
 * header used to claim "plus the PR title/body when the caller exports them", which was a surface
 * it does not have: `PR_BODY=<a private register id> check-meta base HEAD` comes back clean, while
 * the same id in a commit subject is what gets scanned. (That header is corrected in this change.)
 * `public-text-check.mjs`, whose whole job is to keep an open finding — including its existence —
 * out of public text, lives only in the PRIVATE repo, i.e. the one place it is least needed. So
 * for the PR body in the public repo, this file is the only mechanism there is.
 *
 * ⚠ THE PROPERTY, NOT A PROXY. A repo NAME is a proxy — rename the repo and the guard is wrong
 * without a symptom. GitHub puts the property itself in the event payload
 * (`pull_request.base.repo.private`), so the workflow passes that: no network call, no rate
 * limit, no token, and the value comes from GitHub rather than from the author. Measured:
 * `lynox-ai/lynox` is `private=false`, `lynox-ai/lynox-pro` is `private=true`, and a real PR
 * payload carries `base.repo.private`.
 *
 * The slug is kept as a SECOND, independent source — not to decide, but to CONTRADICT. If the
 * two disagree, something is wrong in a way neither value can explain, and the answer is
 * `unknown`.
 *
 * ⚠ FAIL-CLOSED: `unknown` is treated as PUBLIC by the callers, because the failure directions
 * are not symmetric. Wrongly strict is a false red on a `filed` count; wrongly lax publishes the
 * existence of an open finding, and a merged PR body cannot be taken back by anyone but the repo owner
 * through the UI. ⛔ And the false red must SAY that the property was undeterminable — otherwise
 * the author looks for the mistake in their own body, and a false red without a diagnosis is
 * what teaches people to go around a check.
 */
export function repoVisibility({ privateFlag, repoSlug, explicit } = {}) {
  // ⚠ An explicit value that is neither word answers `unknown` rather than falling through to the
  // environment: `--repo-visibility pubic` is a typo, and silently using the env instead would make
  // the strictness depend on which mistake you made. Fail-closed includes the flag.
  if (explicit !== undefined && explicit !== null && explicit !== '') {
    return explicit === 'public' || explicit === 'private' ? explicit : 'unknown';
  }
  const v = String(privateFlag ?? '').trim().toLowerCase();
  const fromProperty = v === 'true' ? 'private' : v === 'false' ? 'public' : null;
  const slug = String(repoSlug ?? '').trim().toLowerCase();
  const fromSlug = slug === 'lynox-ai/lynox' ? 'public'
    : slug === 'lynox-ai/lynox-pro' ? 'private'
      : null;
  if (fromProperty && fromSlug && fromProperty !== fromSlug) return 'unknown';
  return fromProperty ?? fromSlug ?? 'unknown';
}

/**
 * How many findings a text reports as still OPEN, summed over every mention: `<n> filed` (carried
 * into a register row), `<n> open`, `<n> left/remaining/still open`, `<n> deferred`.
 *
 * `fixed` is closed in this diff and `refuted` was no finding. `all fixed` is 0 by definition, and
 * `findings filed privately` carries no number at all, which is the whole point of that form.
 * Every match counts, not the first: `0 filed` early in a line must not hide a later count.
 */
export function openFiledCount(result) {
  // ⛔ `all fixed` and `findings filed privately` had an early `return 0` here, and it was DEAD
  // CODE: neither string can match `<digits> filed`, so removing the line changed no answer on any
  // input — a surviving mutant whose repair is to delete the redundancy rather than to write a
  // test that keeps the extra half alive. What the two forms need is this comment, not a branch.
  // ⛔ No `\b` after `filed`, deliberately, and the mutation round is the argument: nothing drove
  // the word boundary, and its two failure directions are not symmetric. WITH it, `2 filedx` is
  // not counted — fail-OPEN, the direction that publishes a number. WITHOUT it, a string like
  // `2 filedump` would be counted — a false red on text nobody writes. An unwitnessed element
  // whose removal is strictly the safer direction gets removed, not a test that preserves it.
  // The `i` flag and the `+` DO have witnesses: the result grammar accepts `1 Filed`, and a
  // two-digit count must read as itself rather than as its first digit.
  let n = 0;
  for (const m of String(result ?? '').matchAll(OPEN_COUNT)) n += Number(m[1]);
  return n;
}

/** `<n>[x] [findings] filed|open|deferred` and `<n> [findings] left|remaining|still open`. */
const OPEN_COUNT = /(\d+)x?\s+(?:findings?\s+)?(?:filed|open|offen|deferred|(?:left|remain(?:s|ing)?|still|stays?)\s+open)/gi;

/** The message a public record gets when it counts open findings. One place, two callers. */
function openCountRefusal(field, visibility) {
  const out = [
    // ⛔ The FIELD NAME, never the value. This message is printed in an Actions log, which on the
    // public repo anyone can read, and the value is the count being refused — echoing it back
    // would publish the number in the course of refusing it. The repo's own precedent is explicit:
    // public-repo-guard names a commit by its short SHA alone, "never by its subject line". The
    // author has their own body in front of them and needs the field, not a quotation.
    `the \`${field}:\` line counts OPEN findings, and this record goes into a PUBLIC repo.`,
    'A finding that is not yet closed — security or not — must not be named in public text, not even its',
    'existence, which is what that number states. It belongs in the private register row instead.',
    'Write `findings filed privately` (no count), or, if nothing is unresolved, `no findings` /',
    '`<N> findings, all fixed`.',
  ];
  if (visibility === 'unknown') {
    out.push(
      '⚠ AND THE REPO COULD NOT BE DETERMINED: no `pull_request.base.repo.private` in the event payload',
      'and no known repo slug, so this record is treated as PUBLIC — the strict case. If it is the',
      'private repo, the mistake is NOT in your body: pass `--repo-visibility private`, or set',
      '`REPO_PRIVATE` — the workflow fills it from that payload field.',
    );
  }
  return out;
}

// The prose scan lives in guard-patterns/ so the private repo can vendor the same file.
export { proseOpenCountLines };
export { LEGAL_APPROVERS, approvedVerdict };

/**
 * The refusal for a legal sign-off, by the verdict `approvedVerdict` gave. Fails closed: a verdict
 * this function does not know (a later version of the vendored reader may add one) refuses too.
 *
 * @param {string} verdict  what `approvedVerdict` returned
 * @param {string} approved the trimmed value of the `approved:` field
 * @param {boolean} owed    whether the diff owes the `legal` gate (else the record only names it)
 * @returns {string[]}
 */
export function signOffErrors(verdict, approved, owed) {
  const out = [];
  if (verdict === 'missing') {
    out.push(
      owed
        ? 'this diff changes a binding customer text, so the record needs an `approved:` line'
        : 'the record NAMES the `legal` gate, so it needs an `approved:` line — or take `legal` out of `gates:`',
      'naming who signed off on the WORDING and when (e.g. `approved: rafael 2026-08-01`).',
      '`approved: PENDING — <why>` is a valid answer and blocks the merge rather than failing',
      'the format: if the sign-off does not exist yet, saying so is the true line.',
      'Run `/legal-review` first — its findings are what the sign-off is given on.',
    );
  } else if (verdict === 'pending') {
    // An explicit "not yet" is the true answer while the wording is unseen, so it blocks the
    // merge, with a message that does not read as a format complaint.
    out.push(
      `\`approved: ${approved}\` says the sign-off is PENDING — which is the honest answer, so this`,
      'is NOT a format complaint. The merge waits for the sign-off, not for a better line.',
    );
  } else if (verdict === 'not-an-approver') {
    out.push(
      `\`approved: ${approved}\` does not start with who signed off. A sign-off reads`,
      `\`approved: <who> <YYYY-MM-DD> [anything]\`, where <who> is one of: ${LEGAL_APPROVERS.join(', ')}.`,
      'If the sign-off does not exist yet, write `approved: PENDING — <why>`.',
    );
  } else if (verdict === 'undated') {
    // A name without a date cannot be told apart from a sign-off carried over from an
    // earlier revision of the same text.
    out.push(`\`approved: ${approved}\` has no valid ISO date right after the name — a sign-off without one cannot be tied to this revision`);
  } else if (verdict !== 'ok') {
    out.push(`\`approved: ${approved}\` was read as \`${verdict}\`, which this check does not know — refused until it does`);
  }
  return out;
}

/**
 * Lines of a PR body that name a register row (`DEF-<slug>`). The register lives in the private
 * repo; in a public body its ids are no pointer anyone here can follow, only a disclosure, and an
 * id often spells the gap it tracks. The whole body is read, record and prose, code and quotes:
 * the raw body is public, rendered or not. Line numbers only: the refusal does not repeat the id.
 */
// Case-insensitive: a pasted row file name or a hand-typed id can arrive in lower case.
const REGISTER_ID = /(?<![A-Za-z0-9])DEF-[A-Za-z0-9]/i;
const REGISTER_ID_ALL = /(?<![A-Za-z0-9])DEF-[A-Za-z0-9][A-Za-z0-9-]*/gi;

/** A message with every register id in it replaced, so no refusal repeats one into a public log. */
export function withoutRegisterIds(text) {
  return String(text).replace(REGISTER_ID_ALL, 'DEF-…');
}

export function registerIdLines(body) {
  const out = [];
  String(body ?? '').split('\n').forEach((line, i) => {
    if (REGISTER_ID.test(line)) out.push(i + 1);
  });
  return out;
}

/**
 * Lines of the title, body and commit messages that use the wording
 * `disclosure-vocabulary-scan.mjs` warns about in code: a gap left open, work put off, a
 * pointer at where open work is tracked. A squash merge here takes the branch's commit
 * messages as its own, so they reach `main` as permanently as the title.
 *
 * A WARNING, never a refusal, for the reason that scan gives: wording only approximates
 * meaning, and a sentence about what a feature does on purpose is honest and stays.
 * It names the place by line number and never repeats the text: the log is public.
 */
export function openWorkWarnings({ title = '', body = '', commits = [] } = {}) {
  const out = [];
  const say = (where, hits) => {
    if (hits.length === 0) return;
    out.push(
      `${where} may say that work is left open or put off (line ${hits.map((h) => h.line).join(', ')}). ` +
      'In this public repo an open gap is described in the private register, not here; what a ' +
      'feature does on purpose can stay. A hint for whoever merges; it does not fail this check.',
    );
  };
  say('the TITLE', proseWarnings(title));
  say('the body', proseWarnings(body));
  for (const c of commits) say(`the message of commit ${c.sha}`, proseWarnings(c.message));
  return out;
}

/**
 * ── cap-exempt: classes, never prose ─────────────────────────────────
 *
 * A round past the cap (2 code rounds + 1 security round) is allowed only for a named class, and
 * the record names it on a `cap-exempt:` line. Nothing read that line, so anything on it passed,
 * and bodies carried prose after the class. The reason for an exemption belongs in the push
 * request or the handover, never in the body: a public body is permanent. So the line holds a
 * comma list of known classes and nothing else, and it stands inside the record block only.
 * The class check has no transition: an open PR with prose on the line goes red on its next run.
 * A missing line is allowed while `review:` counts at most CODE_ROUND_CAP rounds. Past that the
 * record must carry the line (capRoundErrors): without it, a body with 3 or more code rounds and
 * no line passed here, and only a spot-check by hand could catch it. Which rounds
 * a range really had stays lx delta-check's job; this reads the number the record itself states.
 * That number counts every code round, delta and narrow rounds included, because lx delta-check
 * compares it with the reports. An earlier message here told the author to leave those out, which
 * no body could do and stay green there (core#3669: two review rounds, a narrow fix round and a
 * rewrite round).
 */
export const CODE_ROUND_CAP = 2;
export const CAP_EXEMPT_CLASSES = ['must', 'regression', 'verify-done', 'test-only', 'leak-rewrite',
  'merge-conflict', 'tool-required'];
const CAP_EXEMPT_LIST = CAP_EXEMPT_CLASSES.join(', ');
// The key anywhere outside the block, followed by its colon: a heading, a table cell, a task box, an
// HTML tag or a comment in mid-line renders it as readably as a line of its own, and a reader takes
// `cap_exempt:` or `cap exempt:` for the same line. Case-insensitive. One quantifier stands before the
// colon and none between the parts of the key, so the search is linear on any body (the extractRecord
// note above measured the quadratic shape at 5.6 s). Invisible format characters are removed before
// the search, so a zero-width character inside the key does not hide it.
const CAP_EXEMPT_KEY = /cap[-_ ]?exempt[*_`\s]*:/i;

/**
 * What is wrong with `cap-exempt:` in this body, as messages. Pure. `value` is the record's field
 * (`undefined` when the record has none); `body` is the whole PR body.
 */
export function capExemptErrors(body, value) {
  const errors = [];
  // Split the body the way `extractRecord` reads it: the comments it strips, then the one block it
  // finds in what is left. Everything but that block (the comments included: the API shows them)
  // is outside. With no block or two, all of it is outside, and extractRecord reports the count.
  const hidden = [];
  const keep = (m) => { hidden.push(m); return ''; };
  const visible = String(body)
    .replace(/^[ \t]*<!--[\s\S]*?-->/gm, keep)
    .replace(/^[ \t]*<!--[\s\S]*$/m, keep);
  const fence = new RegExp('^```' + MARK + '[ \\t]*\\r?\\n([\\s\\S]*?)^```', 'gm');
  const found = [...visible.matchAll(fence)];
  const outside = (found.length === 1
    ? visible.slice(0, found[0].index) + '\n' + visible.slice(found[0].index + found[0][0].length)
    : visible) + '\n' + hidden.join('\n');
  if (CAP_EXEMPT_KEY.test(outside.replace(/\p{Cf}/gu, ''))) {
    errors.push('a `cap-exempt:` line stands outside the gate-record block. It belongs inside the '
      + `gate-record block, classes only (${CAP_EXEMPT_LIST}); the reason goes in the push request, `
      + 'not in the body.');
  }
  if (value === undefined) return errors;
  const items = value.split(',').map((s) => s.trim());
  const bad = items.filter((s) => !CAP_EXEMPT_CLASSES.includes(s));
  const twice = items.filter((s, i) => s && items.indexOf(s) !== i);
  if (bad.length || twice.length) {
    const what = bad.length ? (bad[0] ? `\`${bad[0].slice(0, 40)}\` is not a class` : 'an item is empty')
      : `\`${twice[0]}\` is named twice`;
    errors.push(`\`cap-exempt:\` takes classes only: ${what}. Write a comma list of ${CAP_EXEMPT_LIST}; `
      + 'the reason goes in the push request, not in the body.');
  }
  return errors;
}

/**
 * What is wrong with the round count in `review:` against `cap-exempt:`, as messages. Pure. Takes
 * the record's fields (`undefined` when there is no readable record: its own error is reported
 * elsewhere). Reads only the leading count, so a `review:` line in any other shape is left to the
 * format check of the code-review gate; a leading zero counts as its number.
 */
export function capRoundErrors(fields) {
  const m = /^\s*(\d+)\s/.exec(fields?.review ?? '');
  if (!m || Number(m[1]) <= CODE_ROUND_CAP || fields?.['cap-exempt'] !== undefined) return [];
  return [`\`review:\` counts ${Number(m[1])} rounds, past the cap of ${CODE_ROUND_CAP} code rounds, so the record `
    + `needs a \`cap-exempt:\` line inside the gate-record block naming the class: a comma list of ${CAP_EXEMPT_LIST}. `
    + '`review:` counts every code round, the delta and narrow rounds included (lx delta-check compares it with '
    + 'the round reports), so keep the count and name the class: a narrow round on a fix that touches only tests '
    + 'is test-only, a round on a branch rewritten to take a leak out is leak-rewrite, a round on a merge of the '
    + 'base resolved by hand is merge-conflict. After a plain rebase or squash only rounds on the new commits count. '
    + 'The reason goes in the push request, not in the body.'];
}

export const CAP_ROUND_MARK = 'export function ' + 'capRoundErrors(';

/**
 * Whether the merge base predates capRoundErrors, as for the other newly owed lines (ux, delta,
 * security model). An open PR whose rounds ran before the rule landed has no class that says
 * so, and a false class is the prose problem cap-exempt was closed against. Only the round
 * count has this transition, not the class check. A merge onto a main that has
 * the rule brings a branch under it. No base, or a read that throws, counts as not predating.
 */
export function capRoundPredates({ base, read }) {
  if (!base) return false;
  try {
    const self = read(base, UX_SELF_PATH);
    return self === null || !self.includes(CAP_ROUND_MARK);
  } catch {
    return false;
  }
}


/**
 * Commit messages from `git log --format='%h%x1f%B%x1e'`: one record per commit. A message
 * may itself contain the separator bytes, so a record counts only when what stands before
 * its `\x1f` is a hex SHA: the SHA is printed in the warning, and author text must not be.
 * A message that forges a record this way can split itself, and the forged tail is then
 * either dropped or attributed to the hex word it names — never printed.
 */
export function parseCommits(text) {
  return String(text ?? '')
    .split('\x1e')
    .filter((r) => r.includes('\x1f'))
    .map((r) => {
      const i = r.indexOf('\x1f');
      return { sha: r.slice(0, i).trim(), message: r.slice(i + 1) };
    })
    .filter((c) => /^[0-9a-f]{4,40}$/.test(c.sha));
}

export function evaluate(input) {
  const verdict = evaluateRecord(input);
  const { body, title, commits = [], author, visibility = 'unknown' } = input;
  // Same scope as the field rule: public or unknown, never a bot's body. A bot's body can still
  // fail the cap-exempt checks, which run before its exemption, and their message quotes an item
  // of the line: masked here as for a human's errors.
  if (author && /\[bot\]$/.test(author) && visibility !== 'private' && verdict.errors) {
    return { ...verdict, errors: verdict.errors.map(withoutRegisterIds) };
  }
  if (visibility === 'private' || (author && /\[bot\]$/.test(author))) return verdict;
  // The record's own warnings can quote a field value, so they are masked like the errors below.
  const warnings = [...(verdict.warnings ?? []).map(withoutRegisterIds), ...openWorkWarnings({ title, body, commits })];
  const extra = [];
  if (registerIdLines(title).length > 0) {
    extra.push('the TITLE names a register row, and the title becomes the commit subject on the public main branch. Take it out.');
  }
  const idLines = registerIdLines(body);
  if (idLines.length > 0) {
    extra.push(
      `the body names a register row (line ${idLines.join(', ')}), and this body goes into a PUBLIC repo.`,
      'The register is private: here an id points nowhere and can spell out the gap it tracks.',
      'Take it out of the body. The row is closed by a PR in the private',
      'repo that names this PR\'s merge commit; in this repo `closes:` is `none`.',
    );
  }
  const lines = proseOpenCountLines(body);
  if (lines.length > 0) {
    extra.push(
      `the body counts OPEN findings (paragraph at line ${lines.join(', ')}), and this body goes into a PUBLIC repo.`,
      'A finding that is not yet closed must not be named in public text, not even its existence, which is what',
      'a count states. Write `findings filed privately` without a number, or `<N> findings, all fixed`.',
    );
  }
  // Messages of the record checks quote field values (`review:`, `delta:`, `gates:`, `head:`, a
  // stray line); one of them may carry an id. Masked here, once, for every error. The notes that
  // reach this point are fixed sentences (the docs-only ones); the bot note, which quotes the
  // author's login, returned above (with its errors masked). Nothing in them to mask.
  const masked = {
    ...verdict,
    ...(verdict.errors ? { errors: verdict.errors.map(withoutRegisterIds) } : {}),
  };
  if (extra.length === 0) return { ...masked, ...(warnings.length ? { warnings } : {}) };
  const failing = { ...masked };
  delete failing.notices;
  return {
    ...failing,
    ...(warnings.length ? { warnings } : {}),
    ok: false,
    errors: [
      ...(masked.errors ?? []),
      ...extra,
      ...(visibility === 'unknown'
        ? ['⚠ The repo could not be determined, so it is treated as PUBLIC. For the private repo pass `--repo-visibility private`.']
        : []),
    ],
  };
}

function evaluateRecord({ body, head, files, author, visibility = 'unknown', ux = null, delta = null, securityModel = null, agentAwareness = null, capRound = null }) {
  const errors = [];
  const notes = [];
  // `::notice::` lines: fixed sentences the merger must see on a passing record, never errors.
  const notices = [];

  // Read on every body, before the bot exemption and the docs-only return below: a `cap-exempt:`
  // line is as public in a bot's or a docs PR's body as in a code PR's. The record's own error,
  // if it has one, comes first, so a malformed block is not reported as a cap-exempt problem.
  // capRoundErrors(undefined) is already empty; the guard says so for the reader, belt and braces.
  const capRec = extractRecord(body ?? '');
  const capErrors = [...capExemptErrors(body ?? '', capRec?.fields?.['cap-exempt']),
    ...(capRec?.error || capRound?.predates ? [] : capRoundErrors(capRec?.fields))];
  if (capErrors.length) return { ok: false, errors: [...(capRec?.error ? [capRec.error] : []), ...capErrors], notes };

  if (author && /\[bot\]$/.test(author)) {
    return { ok: true, notes: [`author ${author} is a bot — dependency PRs merge through their own workflow`] };
  }

  let required = requiredGates(files);
  if (required === 'empty') {
    return {
      ok: false,
      errors: ['no changed files were reported — refusing to pass on a diff this check could not see'],
    };
  }

  const rec = extractRecord(body ?? '');

  // ── docs-only: nothing is OWED, which is not the same as nothing being READ ──
  //
  // This used to `return { ok: true }` right here, BEFORE `extractRecord` — so on a
  // documentation diff the check reported success without reading the block at all.
  // Two questions had been collapsed into one: "which gates does this diff owe?" and
  // "is the record the author wrote well-formed?". Only the first depends on what the
  // diff touches.
  //
  // Why that was expensive, in the words this file already uses about `'empty'`: the
  // output could not tell "checked and clean" from "never looked". Both printed the
  // same tick. Measured 2026-09-02: a session judged three docs-only PRs by their
  // `gate-record` block and, on one, re-pinned `head:` after an `update-branch` and
  // read the green check as confirmation. It had never been read.
  //
  // And it does not stay quiet. A malformed record on a docs PR is INVISIBLE until
  // someone adds one source file to the same branch — then every field is read at
  // once, on a record that has been "passing" for weeks. Live instance at the time of
  // writing: pro#685 wrote `gates:` as a bullet list, so the two gate attestations
  // under it are read by nothing at all.
  //
  // The fix is an EMPTY requirement set, not a demand for gates a docs diff does not
  // owe: `for (const g of required)` iterates nothing and `required.has('delta')` is
  // false, while the head pin, the gate NAMES, and the shape of every field that IS
  // written are held to exactly what they will be held to the day a source file joins
  // the branch.
  //
  // Two things stay exempt, and both are measured rather than assumed:
  //   1. A docs PR with NO record still passes. Of the 5 open docs-only PRs across
  //      both repos, 4 carry no block; demanding one would turn a fix for a silent
  //      check into a wave of red on work that never claimed anything.
  //   2. `closes:` is not demanded here. `docsOnlyRecord` carries that, and the
  //      exemption is older than this change — a test asserts it directly ("does not
  //      demand it where no record is demanded at all"), and it was deliberately
  //      strengthened to use a record that IS present with `closes:` absent, i.e. it
  //      argues for exactly this case rather than passing by accident.
  //
  // The residue, stated rather than glossed: a docs PR whose record omits `closes:`
  // still turns red the day a source file lands. That path is narrower than it was —
  // it can no longer carry a false CLAIM, only a missing field — but it is not zero.
  const docsOnlyRecord = required === null;
  if (docsOnlyRecord) {
    if (rec === null) {
      return { ok: true, notes: ['diff touches documentation only — no gate record required'] };
    }
    required = new Set();
    notes.push('diff touches documentation only — no gates required; the record is still read');
  }

  if (rec === null) {
    return {
      ok: false,
      errors: [
        'no gate record in the PR body.',
        `Add a \`\`\`${MARK} block naming the head SHA it was taken at, the gates that ran,`,
        'the delta-round verdict, and the mutation count — and `ux:` on any code change.',
        'See .github/pull_request_template.md.',
        'A round is CLEAN when it found nothing. If what it found was all filed as register rows,',
        'write `delta: filed privately on <from>..<to>`. Findings do not block a merge; carrying them silently does.',
        'In this public repo `closes:` is `none`; a row is closed in the private repo.',
      ],
    };
  }
  if (rec.error) return { ok: false, errors: [rec.error] };

  const f = rec.fields;

  // The load-bearing check. Nearly everything else here is an attestation; this one is
  // a fact CI can establish on its own, and it is the failure that actually
  // recurs — gates run, then more commits land.
  // Compared case-insensitively: a SHA pasted from a tool that upper-cases it is
  // the same commit, and a false red here is how a guard earns a bypass.
  const pinned = (f.head ?? '').toLowerCase();
  if (!pinned) {
    errors.push('record has no `head:` — without it nothing ties the gates to this code');
  } else if (!/^[0-9a-f]+$/.test(pinned)) {
    // Catches the template placeholder and anything else that is not a SHA,
    // separately from a real-but-stale one. Same red, different instruction.
    errors.push(`\`head: ${f.head}\` is not a commit SHA — fill it in with \`git rev-parse --short HEAD\``);
  } else if (pinned.length < 7) {
    errors.push(`\`head: ${f.head}\` is too short to name one commit — use at least 7 characters`);
  } else if (!head.toLowerCase().startsWith(pinned)) {
    errors.push(
      `record pins head \`${f.head}\`, but this PR's head is \`${head.slice(0, 12)}\`. ` +
      'Commits landed after the gates ran: re-run them and update the record.',
    );
  }

  const claimed = new Set((f.gates ?? '').split(',').map((g) => g.trim()).filter(Boolean));
  for (const g of claimed) {
    if (!KNOWN_GATES.has(g)) errors.push(`unknown gate \`${g}\` — known: ${[...KNOWN_GATES].join(', ')}`);
  }
  for (const g of required) {
    if (!claimed.has(g)) errors.push(`this diff requires the \`${g}\` gate; the record does not list it`);
  }

  // ── closes: which register rows this PR settles ─────────────────────────────
  //
  // MANDATORY, with `none` as a valid answer. That combination is the whole
  // point and it is not pedantry: an OPTIONAL field is absent both when a PR
  // closes nothing and when its author was in a hurry, so absence says nothing
  // and a query over it cannot be trusted. Required-with-`none` turns "this
  // closes no row" into a statement someone made, and costs that author four
  // characters.
  //
  // Measured reason it exists: on 2026-08-24 two register rows still read
  // `open` four days after their fix merged, and the week's cut ranked finished
  // work above unfinished. The detector our own notes recommend for that —
  // `git log --grep "<id>"` — was measured at recall 0/2, because neither
  // fix commit named its row. Nothing required it to. This is that requirement;
  // the query is exact once the datum exists.
  //
  // SHAPE only, never existence — and NOTHING else checks existence either, in
  // either repo. `deferred-id-guard` reads REGISTER.md for duplicate ids; it
  // never sees a PR body, and core has no such script at all. So a `closes:`
  // naming a row that does not exist passes, and that is a stated gap rather
  // than a division of labour (an earlier version of this comment claimed the
  // latter, which was a control that did not exist).
  //
  // Existence is not checkable HERE for a real reason: the register lives in the
  // pro repo, so a core PR cannot reach it, and a rule that passes in one repo
  // and fails in the other teaches people to leave the field out.
  //
  // In this PUBLIC repo the field takes only `none` (2026-10-15). A row named here
  // is no pointer anyone can follow, and its id can spell out the gap it tracks.
  // The `git log --grep <id>` purpose moves to the private repo, where the PR that
  // closes the row names this PR's merge commit. The id shape below still runs for
  // a private-visibility run (`--repo-visibility private`).
  const closes = f.closes;
  if (closes === undefined) {
    // Nested rather than `&& !docsOnlyRecord` on the `if`: that form skipped the
    // error and then fell into the `else if`, which dereferences `closes`. The
    // existing test caught the crash on the first run.
    if (!docsOnlyRecord) errors.push(
      (visibility === 'private'
        ? '`closes:` is missing — name the register rows this PR settles, or `closes: none`. '
        : '`closes:` is missing — write `closes: none`; in this public repo the field takes nothing else. ') +
      'It is required WITH `none` allowed on purpose: an optional field is absent both when ' +
      'nothing is closed and when someone forgot, and then nobody can tell those apart.',
    );
  } else if (closes.toLowerCase() !== 'none') {
    // Case-insensitive, for the same reason `head:` is: `None` is what a person
    // types, and a false red on a legitimate PR is how a guard earns a bypass.
    const ids = closes.split(/[,·]/).map((s) => s.trim()).filter(Boolean);
    if (ids.length === 0) {
      errors.push('`closes:` is empty — write `closes: none` if this PR settles no register row');
    } else if (visibility !== 'private') {
      // In a public repo the field takes only `none`. A core PR cannot settle a row it cannot see:
      // the register is private, and a named row is a public disclosure of it. The row is closed by
      // a private PR that names this PR's merge commit, so `git log --grep <id>` stays exact where
      // the register lives. The value is not echoed (see `withoutRegisterIds`).
      errors.push(
        '`closes:` names something other than `none`. In this PUBLIC repo it takes only `none`: the register',
        'is private, so a row named here is a disclosure, not a pointer. Close the row in a private-repo PR',
        'that names this PR\'s merge commit.',
      );
    }
    for (const id of visibility === 'private' ? ids : []) {
      // `[A-Za-z0-9-]`, not `[a-z0-9-]`. The lower-case-only class
      // refused a row that EXISTS — a false red on a correct answer, which this
      // file elsewhere calls the way a guard earns a bypass. Found in pro, where
      // the same class ALSO made the heading scan mint a phantom id; core has no
      // heading scan (the register is not in this repo, see below), so only the
      // shape half applies here.
      if (!/^DEF-[A-Za-z0-9-]+$/.test(id)) {
        errors.push(`\`closes: ${id}\` is not a register id — use \`DEF-<slug>\`, a comma-separated list, or \`none\``);
      }
    }
  }

  // `delta` and `mutations` describe a CODE round, so they are demanded only when one
  // was owed. A markdown-only legal change has neither, and forcing those fields would
  // buy a fabricated line — a record filled in to get past CI is worth less than none.
  //
  // ⚠ THE DUPLICATION WITH PRO IS DELIBERATE, and the same reasoning as the test-temp-root
  // helper: the two repos are decoupled by design, each ships its own `gate-record.mjs`, and a
  // CI record check is not a wire contract — so it does not belong in the vendored `contract/`
  // either. Two copies beat a dependency that exists to share one branch. They may diverge, and
  // nothing breaks if they do: each governs its own repo's records. pro's copy landed first
  // (pro#1406); this is the same field with the same accepted shapes. That makes the grammar of a
  // record shared, not its verdict: each script also runs rules only it has (here the public-body
  // rules, in pro its own rules for `closes:` ids, and in both their own `SECURITY_PATHS`, so
  // which gates a diff owes), and a record that passes one may fail the other. `wrongRunErrors`
  // therefore refuses a run from the other repo's checkout. (The prose scan is the opposite case: a weaker copy lets public
  // text through, so it has ONE source in guard-patterns/, for pro to vendor.)
  //
  // ⛔ WHY THIS FIELD EXISTS, and it is a measured reason rather than a tidiness one.
  //
  // `gates:` is a list of names. The check verifies that the names are KNOWN and that the ones this
  // diff owes are present — nothing more, and nothing more is possible from a body. On 2026-10-02 a
  // PR listed `code-review` with no round behind it, this check went green because the line was
  // there, and it merged. The review was then run late and found FIVE things, four with code
  // effect: a wiring test satisfiable from outside its own subject, a teardown no test covered, two
  // opposite outcomes sharing one value, and a file in no typecheck project while the PR said
  // "typecheck clean". The attestation-without-a-round is therefore not a paperwork failure; it let
  // four defects through, counted.
  //
  // It CANNOT prove a round happened. What it does is make the omission impossible — the author has
  // to write down what the round found, which turns forgetting into a deliberate lie. Same shape as
  // `approved:` for binding texts, one step more general.
  //
  // ⛔ AND THE FORM HAD TO BE REBUILT ONCE, which is the part worth reading. The first cut accepted
  // `all fixed` or `<n> fixed, <n> filed` and nothing else. A refuter measured what that does:
  //   · a finding that the author CHECKED AND REJECTED (the refuter was wrong) has no slot, so the
  //     honest author must write `filed` for a register row that does not exist, or quietly lower N;
  //   · the first `review:` line anybody actually wrote — `2 findings, 2 fixed` on an open PR —
  //     was REFUSED, because `all fixed` was the only accepted way to say "all of them".
  // A mandatory format that cannot express a legitimate state forces a lie, and the first cut
  // forced two. So the result is now a BREAKDOWN whose parts must sum to N, with a `refuted` slot,
  // and `<N> fixed` for all of them needs no special word.
  //
  // ⚠ Case-insensitive and a trailing full stop allowed, deliberately, like `head:` and
  // `closes: none` — a false red here is how a guard earns a bypass. The model slot is NOT an
  // allowlist (it would date) but must START WITH A LETTER and have at least two characters, so
  // neither `1 x round` nor `1 ... round` passes as evidence.
  //
  // ⚠ Two characters, not three, and the floor was MEASURED rather than chosen: three refused `o3`
  // and `r1`, which are real model names, and a gate that refuses a true answer earns a bypass. The
  // two halves also do different work — punctuation satisfied the old class (`...` passed AS the
  // model name), while a single letter still says nothing — so each half owes its own witness.
  //
  // Which witness carries which half, because getting this backwards is easy: `1 x round` is the
  // LENGTH witness — `[a-z]` ACCEPTS `x`, and only the floor refuses it — and `1 ... round` is the
  // LETTER witness, because three dots clear the floor. What `1 x round` cannot witness is the SIZE
  // of the floor: `{2,}` and `{1,}` both refuse a bare `x`, which is exactly why the mutant that
  // lowered it survived, and why the ACCEPTING side needs its own assertion (`1 o3 round`).
  //
  // Not demanded for the other gates: `delta` carries its verdict in `delta:`, `legal` in
  // `approved:`. ⚠ `security` has NO evidence line and wants the same treatment — left out so this
  // is one gate, one field, fully tested, and filed as a register row.
  if (required.has('code-review')) {
    const raw = (f.review ?? '').trim().replace(/\.$/, '');
    if (!raw) {
      errors.push(
        'this diff owes the `code-review` gate, so the record needs a `review:` line saying what the round FOUND.',
        `Format: \`review: ${REVIEW_FORMAT}\` — e.g. \`review: 1 opus round, no findings\`,`,
        '`review: 1 opus round, 5 findings, all fixed`, or `review: 1 opus round, 5 findings, 3 fixed, 1 filed, 1 refuted`.',
        'The model is the one that RAN the round (your own, if you reviewed it yourself).',
      );
    } else {
      const m = /^(\d+)\s+([a-z][a-z0-9.+-]{1,})\s+rounds?\s*,\s*(.+)$/i.exec(raw);
      if (!m) {
        errors.push(
          `\`review: ${raw}\` is not \`${REVIEW_FORMAT}\` — e.g. \`review: 1 opus round, no findings\`.`,
          'The model slot takes a short HANDLE: a letter, then at least one more character from',
          '`[a-z0-9.+-]` — so neither `1 x round` nor `1 ... round` passes as evidence. Two characters,',
          'not three, because a floor of three refused `o3` and `r1`.',
          'Write the handle, not a provider id: `gpt_4o`, `deepseek/r1` and `llama3:8b` are refused',
          'because `_`, `/` and `:` are outside the class, and a space cannot occur at all — the',
          'format reads the slot as ONE token.',
        );
      } else if (Number(m[1]) < 1) {
        errors.push(`\`review: ${raw}\` claims ${m[1]} rounds — a gate with no round is the omission this field exists for.`);
      } else {
        const result = m[3].trim();
        errors.push(...roundResultErrors(result, `review: ${raw}`));
      }
    }
  }

  // ⭐ `security:` — what the security round ASKED, by naming where it came from.
  //
  // WHY IT IS THE ORIGIN AND NOT THE QUESTION. `review:` carries round count, model and result,
  // all of them enumerable. The obvious shape for this field was "name the question the round
  // asked" — and the question is free text, which is exactly what was measured as uncheckable
  // when `review:` was built (three patterns too narrow, one of them against this file's own PR
  // body). A mandatory free-text field at the scale this gate runs becomes a phrase nobody reads.
  //
  // MEASURED, because the scale is the argument: `security` appears in the `gates:` line of
  // 90 of 202 merged PRs with a gate record (17 of 55 in pro, 73 of 147 in core, over the last
  // 150 merged PRs per repo). A second count over a wider set found 127 of 281 — different sets,
  // and the QUOTE is what survives both: 44.6 % against 45.2 %, so roughly every second PR with
  // a record owes this gate. A field that is wrong for one PR in two is not a field.
  //
  // ⚠ What this buys is not a true line — it will often be wrong. It is a FALSIFIABLE one.
  // `gates: security` without a line is an assumption nobody can contradict; `security: own round`
  // is a claim a refuter can take apart. The one instance on record surfaced exactly that way: a
  // track carried `security` on the strength of a PARITY run, whose brief was "does v2 behave like
  // v1", which is behavioural equality and not "what is new or loosened". It was caught by a
  // question, not by a measurement — and `leaning on …` is that question, built in.
  //
  // ⭐⭐ THREE values, and the third is the one that makes the other two honest.
  // `own round` and `leaning on <what>` cover two states. The third exists too: the session does
  // not KNOW whether the round was its own. ⚠ An earlier draft of this comment called it "the most
  // common", which is UNMEASURED — one instance is on record (the parity run of 2026-10-02), and a
  // frequency claim in a paragraph that argues from measurement is the thing this file keeps
  // catching elsewhere. What is established is that the state OCCURS and produced a wrong record.
  // That is how the recorded instance arose — not by deception, but because nobody had asked.
  // A closed vocabulary of two
  // forces that session to write `own round`, i.e. to lie, and this field exists to stop exactly
  // that. So `origin unclear` is a FULL value, not an escape hatch: when an instrument cannot
  // tell two cases apart, the repair is to SAY so, not to guess better.
  //
  // The result half is `roundResultErrors`, the same grammar `review:` uses — one grammar, two
  // callers, and the mutants that witness it witness it for both.
  //
  // ⚠ `leaning on <what>` takes no comma, because the comma is what separates origin from result.
  // That is a real limit and the message says it rather than letting the parse go wrong quietly.
  //
  // ⭐ `[^,]*?` and not `[^,]+?`, which looks like a loosening and is the opposite: with `+?` the
  // reference `leaning on , x` fails the SHAPE and gets the generic "is not `<origin>, <result>`"
  // message, while `leaning on  , x` (two spaces) reaches the empty-reference check and gets the
  // precise one. Same defect, two diagnoses, decided by a space the author cannot see. With `*?`
  // the shape accepts the empty reference and the content check refuses it — one defect, one
  // message. Measured both ways; the refusal is identical, only the diagnosis differs, and a
  // diagnosis that depends on invisible whitespace is the kind a reader cannot act on.
  //
  // ⭐ And the `[^,]` in that pattern is an ANCHOR AGAINST A LATER EDIT, not a second check on the
  // input — measured, because it looks like a duplicate of what `+?` already does. Over eight
  // reference shapes, `[^,]+?` and `.+?` produce identical origin/result splits: lazy matching
  // stops at the first comma either way, so removing the class ALONE changes nothing and that
  // mutant is equivalent. ⚠ Equivalent FOR THIS FIELD, not for the regex: `.` does not match `\r`
  // or a newline and `[^,]` does, so the two patterns differ on a value containing one. That value
  // cannot reach here — the record parser refuses a line that is not `field: value` before this
  // code runs — which is why the equivalence holds where it is claimed and nowhere wider. What the class defends against is the quantifier losing its `?`:
  // `.+` greedy reads `leaning on a, b, no findings` as origin `leaning on a, b` and result
  // `no findings`, which PASSES — silently, because that result is valid. `[^,]+` greedy still
  // stops at the comma. So the class and the laziness guard one door from two sides, and only
  // removing BOTH opens it; that combination is a mutant the tests kill.
  if (required.has('security')) {
    const raw = (f.security ?? '').trim().replace(/\.$/, '');
    if (!raw) {
      errors.push(
        'this diff owes the `security` gate, so the record needs a `security:` line saying WHERE the',
        'round came from, which model ran it, and what it found. Format: `security: <origin> (<model>), <result>`,',
        'where origin is `own round`, `leaning on <what>`, or `origin unclear` and the model is `opus` or `fable`',
        '— e.g. `security: own round (opus), no findings`, `security: leaning on the parity run (opus), no findings`,',
        '`security: origin unclear (fable), findings filed privately`.',
        '⚠ `origin unclear` is a FULL answer, not an admission: if you cannot tell whether the round was',
        'its own, saying so is the true line, and writing `own round` instead is the lie this field exists for.',
        '⚠ And THIS REPO IS PUBLIC, so the result half carries no count of open findings: write',
        '`findings filed privately`, and the number lives in the private register row.',
      );
    } else if (raw.length > SECURITY_LINE_MAX) {
      // ⛔ A length cap BEFORE the pattern, because the pattern is polynomial: `\s+`, the lazy
      // `[^,]*?` and `\s*` overlap on whitespace, so `leaning on ` + a few thousand spaces + `x`
      // takes seconds — measured cubic, 6 s at 2000 spaces — and a body of the size GitHub allows
      // holds the runner slot until the job's timeout. A real line is a few dozen characters.
      errors.push(
        `the \`security:\` line is ${raw.length} characters long; it may be at most ${SECURITY_LINE_MAX}.`,
        'Write the origin, the model and the result: `own round (opus), no findings`.',
      );
    } else {
      // The model sits in parentheses between origin and comma: `own round (opus), no findings`.
      // `[^(),]*` keeps a parenthesis or comma out of the model slot. ⚠ The reverse is open by the
      // grammar: the lazy reference may itself hold a parenthesis, so `leaning on the run (sonnet)
      // (opus), …` reads the reference as `the run (sonnet)`. A shape rule for that (refuse a
      // reference ending in `)`) was tried and failed both ways: `(sonnet) x (opus)` walked past it
      // and `run (#123) (opus)` was refused. What is wrong in that line is not its shape but a
      // MODEL NAME outside the model slot, so that is what is refused: a reference that names a
      // model, by word. A reference may hold a PR number in parentheses; it may not hold a model.
      const m = /^(own\s+round|origin\s+unclear|leaning\s+on\s+[^,]*?)(?:\s*\(([^(),]*)\))?\s*,\s*(.+)$/i.exec(raw);
      if (m && !securityModel?.predates) {
        if (m[2] === undefined && MODEL_IN_PARENS_BEFORE_COMMA.test(m[3])) {
          // The model is there, behind a comma that was read as the separator — `leaning on a, b
          // (opus), …`. "names no model" would be true of the parse and false of the line.
          errors.push(
            `\`security: ${raw}\`: the model in parentheses comes after a comma, so it was read as part of the result.`,
            /^leaning/i.test(m[1])
              ? 'The comma separates origin from result; write the reference without one: `leaning on a b (opus), no findings`.'
              : 'The model goes right after the origin, before the comma: `own round (opus), no findings`.',
          );
        } else {
          errors.push(...securityModelErrors(m[2], `security: ${raw}`));
        }
        if (/^leaning/i.test(m[1]) && MODEL_WORD.test(m[1].replace(/^leaning\s+on/i, ''))) {
          errors.push(
            `\`security: ${raw}\`: the reference names a model; the model goes in the parentheses after the origin, once.`,
            'Write `leaning on the parity run (opus), no findings` — a model name in the reference is read as a second claim.',
          );
        }
      }
      if (!m) {
        errors.push(
          `\`security: ${raw}\` is not \`<origin> (<model>), <result>\`.`,
          'The origin is one of three: `own round` · `leaning on <what>` · `origin unclear`, followed by the',
          'model in parentheses: `own round (opus), no findings`.',
          '⚠ A `leaning on <what>` reference carries NO comma — the comma separates origin from result,',
          'so write `leaning on the v1/v2 parity run (opus), no findings` and keep the reference in one piece.',
        );
      } else if (/^leaning/i.test(m[1]) && !/[\p{L}\p{N}]/u.test(m[1].replace(/^leaning\s+on/i, ''))) {
        // ⛔ A reference made of whitespace or punctuation passes the shape and says nothing.
        // `leaning on  , no findings` and `leaning on -, no findings` were ACCEPTED — measured —
        // and the whole point of this origin is that it names something a reader can go and check.
        // An empty reference is the one answer that is neither true nor false, which is exactly
        // what `origin unclear` exists for: it is the honest form of "I cannot name it".
        errors.push(
          `\`security: ${raw}\` leans on nothing — the reference has no letters or digits.`,
          'Name what the round was: `leaning on the v1/v2 parity run`. If you cannot name it,',
          '`origin unclear` is the honest answer and carries no penalty.',
        );
      } else {
        const resultErrors = roundResultErrors(m[3].trim(), `security: ${raw}`);
        errors.push(...resultErrors);
        // ⚠ The diagnosis would otherwise point at the wrong end. `leaning on a, b, no findings`
        // parses as origin `leaning on a` and result `b, no findings`, so the grammar refuses the
        // RESULT and the author reads "the result must read `no findings` or …" while the actual
        // cause is a comma inside the reference. A message that is technically true and points
        // somewhere else costs more than no message: it sends the reader to the wrong half.
        if (resultErrors.length > 0 && /^leaning/i.test(m[1])) {
          errors.push(
            '⚠ If your `leaning on …` reference contains a COMMA, that comma was read as the',
            'separator and everything after it as the result — write the reference without one.',
          );
        }
      }
    }
  }

  if (required.has('delta')) {
    // A delta round that left something unhandled is a reason not to merge, so there
    // are exactly two accepted values, and they differ only in what the last round found:
    //   · `clean on <from>..<to>`: it found nothing (2026-12-11; before, `clean` also
    //     covered findings filed as rows, and the word then claimed more than happened);
    //   · `filed privately on <from>..<to>`: everything it found was filed as a register
    //     row. No count and no row here: a public body carries neither. NOT via `closes:`,
    //     which names rows this PR SETTLES; a freshly filed row is open, and putting it
    //     there corrupts the very datum that field exists to make queryable.
    // Both say the round ran at the head `head:` names. No exception, and that is deliberate.
    //
    // Deliberate because every fix produces a new head, so this is strict: fix,
    // re-run, attest. It terminates the ordinary way — when a round finds nothing.
    //
    // An escape hatch for "the delta since only deleted something harmless" was
    // drafted and CUT: review found a defect in every draft of it. Do not re-draft
    // it here.
    //
    // NOT a third accepted value either: someone merging while attesting an unclean
    // round is the failure this field exists for. The restriction was never the
    // problem — its description was.
    // Since the range rule, "it ran at the head" is computed, not described (see `deltaRangeErrors`).
    // `delta` is null only where no caller handed it in; `main` always does.
    if (delta && !delta.predates) {
      const rewrite = (f.delta ?? '').endsWith(DELTA_REWRITE_SUFFIX);
      const range = DELTA_RANGE.exec(rewrite ? f.delta.slice(0, -DELTA_REWRITE_SUFFIX.length) : (f.delta ?? ''));
      if (!range) {
        errors.push(
          `\`delta:\` must read \`clean on <from>..<to>\` or \`filed privately on <from>..<to>\` (got \`${f.delta ?? '<missing>'}\`):`,
          'the commits the delta round read, ending at this head — e.g. `delta: clean on e91555e4..35644af2`,',
          'where `35644af2` is `head:`. `clean` means the round found nothing. `filed privately` means its',
          'findings were all filed as register rows: no count and no row here, since a public body',
          'carries neither. A merge of the base branch after the round may follow `<to>`.',
        );
      } else {
        const rangeErrors = delta.check(range[1], range[2], f.delta.startsWith('filed') ? 'filed privately' : 'clean', rewrite);
        errors.push(...rangeErrors);
        if (rewrite && rangeErrors.length === 0) notices.push(DELTA_REWRITE_NOTICE);
      }
    } else if (f.delta !== 'clean') {
      errors.push(
        `\`delta:\` must be \`clean\` (got \`${f.delta ?? '<missing>'}\`) — an unclean delta round is not a merge.`,
        'This branch predates the range rule, so it knows only the bare `clean`: nothing the round',
        'found is left unhandled (fixed here, or filed as a register row, not listed in `closes:`),',
        'and it ran at the head `head:` names. Rebase onto main for `filed privately on <from>..<to>`.',
      );
    }

    const mut = MUTATIONS_LINE.exec(f.mutations ?? '');
    if (!mut) {
      errors.push('`mutations:` must read `<n> killed, <n> survived`, or with equivalent mutants `<n> killed, <n> survived, <n> equivalent (<name>: <reason>; …)`');
    } else {
      if (Number(mut[2]) > 0) {
        errors.push(`${mut[2]} surviving mutation(s) reported — a survivor means no test covers that line`);
      }
      errors.push(...equivalentErrors(mut[3], mut[4]));
    }
  }

  // A binding text does not ship on an assistant's judgement. `/legal-review` produces
  // flags, never advice, and its counsel-half is explicitly not self-authorable — so the
  // wording needs a human yes on the record before it reaches a customer.
  //
  // An attestation, like most lines here. It cannot prove the sign-off
  // happened; it makes FORGETTING impossible — the failure that actually recurs — and
  // turns the alternative into a deliberate lie rather than an oversight.
  // ⛔ THE PUBLIC RESTRICTION BELONGS TO THE FIELD, NOT TO THE BRANCH — and the first cut of this
  // got that wrong in two ways at once, both found by refuting it:
  //
  //   1. The `security:` branch runs only when the diff OWES the gate, so a record that merely
  //      NAMES it — or carries the line on a diff with no security path — was never read.
  //      Measured: a `2 filed` security line on a plain code diff came back GREEN. A rule hung on
  //      `required` is a rule about the DIFF; this one is about the TEXT.
  //   2. The count was read from the result half only, so the origin's free text carried it
  //      instead: `security: leaning on the 2 findings 2 filed round, no findings` was GREEN.
  //
  // Reading the WHOLE field value fixes both, and it is the honest scope: what must not become
  // public is the NUMBER anywhere in the line, not the number in one slot of it.
  //
  // EVERY field, not two: a field whose grammar does not run on this diff (`security:` on a
  // code-only diff, `review:` on a docs diff) accepts any wording, and so does an unknown field
  // (`open: 3`). And `review:` ALWAYS, not only where security is in play: an earlier cut exempted
  // a review count with no security gate named, reasoning that an open CODE defect counted in
  // public breaks no rule. The rule is wider: no open gap is named in public text, security or not.
  //
  // The record's PROSE is read by `proseOpenCountLines` (guard-patterns/prose-open-count.mjs), with a narrower pattern.
  // Bounded, not exact: a count in words ("two remain") passes.
  if (visibility !== 'private') {
    for (const [field, raw] of Object.entries(f)) {
      const value = String(raw ?? '').trim();
      if (!value) continue;
      if (openFiledCount(value) > 0) errors.push(...openCountRefusal(field, visibility));
    }
  }

  // A record that NAMES `legal` is read too, not only a diff that owes it: a sign-off the record
  // claims has to be one.
  if (claimed.has('legal') || required.has('legal')) {
    const approved = (f.approved ?? '').trim();
    errors.push(...signOffErrors(approvedVerdict(approved), approved, required.has('legal')));
  }

  // `ux` is judged in `main` (it reads files at two commits); `null` means nobody judged it, which
  // only a caller that is not `main` can produce — the CLI test holds `main` to passing it.
  const uxVerdict = ux ?? { line: false, review: false, why: [] };
  if (uxVerdict.predates) notes.push('ux: not owed — this branch\'s merge base predates the `ux:` line; rebasing onto main brings it under the rule');
  if (required?.has('security') && securityModel?.predates) notes.push('security: the model is not owed — this branch\'s merge base predates the model in the `security:` line; merging main into it brings it under the rule');
  if (required?.has('delta') && delta?.predates) notes.push('delta: the bare `clean` still counts — this branch\'s merge base predates the range; rebasing onto main brings it under the rule');
  for (const w of uxVerdict.review ? uxVerdict.why : []) notes.push(`ux review owed: ${w}`);
  errors.push(...uxErrors(f.ux, uxVerdict, visibility));

  // `agent-awareness` warns, never fails; judged in `main` like `ux`, `null` when nobody judged it.
  const aaOwed = agentAwareness ?? { adds: [] };
  const aaWarnings = [
    ...(aaOwed.unjudged ? [`agent-awareness: not judged — ${aaOwed.unjudged}`] : []),
    ...agentAwarenessWarnings(f['agent-awareness'], aaOwed),
  ];
  const withAa = aaWarnings.length ? { warnings: aaWarnings } : {};
  // A notice describes a PASSING record; on a failing one it would only stand above the errors.
  return errors.length ? { ok: false, errors, ...withAa } : { ok: true, notes, ...withAa, ...(notices.length ? { notices } : {}) };
}

/** The PR body and title from a GitHub event payload file; empty strings where absent. */
export function readEventPr(path) {
  const pr = JSON.parse(readFileSync(path, 'utf-8'))?.pull_request ?? {};
  return { body: typeof pr.body === 'string' ? pr.body : '', title: typeof pr.title === 'string' ? pr.title : '' };
}

/**
 * ── delta: the range the delta round covered ──────────────────────────────────
 *
 * `delta: clean` was free text. Twice it stood in a body without a round behind it at the head:
 * once copied from the template with no round run at all, once from a round that stopped one
 * commit short of a commit that changed behaviour. Both were found only by asking. So the field
 * names the range the round read, `delta: clean on <from>..<to>`, and this check computes what
 * the sentence used to describe:
 *   · `<from>` and `<to>` are commits this checkout has, `<from>` an ancestor of `<to>`, and the
 *     two differ (an empty range covers nothing);
 *   · `<to>` is the head — or every commit between `<to>` and the head, along the first parent,
 *     is a merge of the base branch that git would have made on its own: its second parent is an
 *     ancestor of the base branch's tip, and its tree is the tree `git merge-tree` writes for its
 *     two parents. An update from main brings in reviewed code and nothing of the author's; a
 *     hand-resolved conflict, a merge of any other branch, or any other commit after `<to>` is
 *     new content the round did not read, and is refused.
 * Whatever cannot be read — a commit the checkout lacks, a shallow checkout, a git error — is
 * refused too. An unreadable range is not a covered one.
 *
 * What it computes is the END of the range. `<from>`, and whether a round ran at all, stay the
 * author's word: a body copied from the template passes with any `<from>` once `<to>` is the head.
 * So the second incident above is caught when the author names the commit the round really
 * ended at; the first is not. Nor does it check that the round FOUND nothing unhandled.
 *
 * THE TRANSITION, as for `ux:`: a PR whose merge base predates this function may still write the
 * bare `delta: clean`. The test is whether this script AT THE MERGE BASE contains
 * `DELTA_LINE_MARK`; rebasing onto main brings a branch under the rule. No `--base`, or a base
 * that cannot be read, holds the branch to the range.
 */
export const DELTA_LINE_MARK = 'export function ' + 'deltaRangeErrors(';
/**
 * `clean on <from>..<to>` or `filed privately on <from>..<to>`: abbreviated or full commit ids,
 * lower-case hex. `filed privately` (2026-12-11) is for a last round whose findings were all filed
 * as register rows: `clean` would claim it found nothing, and a count or row in a public body is
 * not allowed. Like `security: … findings filed privately`, it carries no number. The rows and
 * their count go into the private push request instead, in the operator's delta-check form,
 * which checks them; that request is not this body and this check does not read it.
 */
export const DELTA_RANGE = /^(?:clean|filed privately) on ([0-9a-f]{7,40})\.\.([0-9a-f]{7,40})$/;
/**
 * ⭐ A REWRITTEN BRANCH: `delta: clean on <old head>..<new head> (rewrite)`.
 *
 * The leak rule fixes a term in an unpushed branch by rewriting the commits that added it, never by
 * a fix on top. After that every round names the old commits, and the new head descends from none
 * of them, so the range above refuses (`<from>` is not an ancestor of `<to>`). The operator's
 * delta-check proves such a rewrite locally (`--rewrite-of <old head>`: same fork point, the same
 * commits paired by message and author, text-only diffs, and one round on the old..new diff).
 *
 * This check CANNOT repeat that proof: the old head carries the leaked term and is never pushed, so
 * it is not in this checkout at all. With the suffix, then, `<from>` is not looked up as an
 * ancestor; it is the author's word, and the proof is delta-check's. What this check still
 * computes is the END of the range, exactly as without the suffix. Two refusals stay: a `<from>`
 * this checkout has that is in the head's history (an ordinary range, or a commit a base merge
 * brought in: nothing was rewritten, so drop the suffix), and an empty range; a `<from>` outside
 * the head's history but in that of a `<to>` off the head is refused too, by the end-of-range
 * check. Without the suffix nothing changes: a typo in `<from>` is still refused.
 *
 * A green check on this form therefore says nothing about where the range starts. The
 * `::notice::` a passing rewrite prints marks the record for the merger; the ancestry of the start
 * must be verified outside CI, with `lx delta-check --rewrite-of <old head>`.
 */
export const DELTA_REWRITE_SUFFIX = ' (rewrite)';
/** The notice a passing `(rewrite)` range prints. */
export const DELTA_REWRITE_NOTICE = 'delta range is a rewrite; the ancestry of its start was not checked here, the proof is the local `lx delta-check --rewrite-of <old head>`';

/**
 * ⭐ EQUIVALENT MUTANTS.
 *
 * A mutant that changes no behaviour cannot be killed by any test. Before this the field knew
 * only `killed` and `survived`, and a survivor fails the check — so the equivalent mutant was
 * either reported as a survivor (and blocked the merge wrongly) or left out of the count and
 * argued in the body's prose (four times in both repos), where no check reads it, and a reader
 * of `21 killed, 0 survived` does not learn that three mutants were argued away.
 *
 * The form: `<n> killed, <n> survived, <n> equivalent (<name>: <reason>; <name>: <reason>)`, as
 * the mutation runner prints it for mutants its spec marks `"equivalent": "<reason>"` and that
 * survived.
 *
 * ⛔ The count alone would be worse than the prose it replaces: "equivalent" is the most convenient
 * word for a mutant one could not kill, and from outside it cannot be told apart from "I found no
 * test". So the clause carries a reason PER MUTANT, named, and the number must match the entries.
 * The reason must name the STRUCTURE the equivalence follows from ("`last` is never hidden at the
 * check: the push and `shown()` are one statement"), not a result ("no test kills it"). What this
 * check computes is the shape: one entry per counted mutant, distinct names, a reason of at least
 * `EQUIVALENT_REASON_MIN_WORDS` words with a letter that is not made of result words alone. ⚠ That
 * catches the stock phrases, not a result in other words: "the suite does not exercise this branch"
 * passes. Whether a reason names a structure, and whether it is TRUE, stays the author's word and
 * the reviewer's read, like every line here; what the clause changes is that the reason now stands
 * in the one line every reader of the count reads.
 */
export const MUTATIONS_LINE = /^\s*(\d+)\s+killed\s*[,/]\s*(\d+)\s+survived(?:\s*,\s*(\d+)\s+equivalent\s*\((.*)\))?\s*$/;
/** The fewest words an equivalent mutant's reason may have. */
export const EQUIVALENT_REASON_MIN_WORDS = 6;
/** Words that state a RESULT; a reason made of these alone names no structure. */
const RESULT_WORDS = new Set([
  'a', 'an', 'the', 'it', 'is', 'are', 'be', 'was', 'this', 'that', 'mutant', 'mutants', 'mutation',
  'equivalent', 'no', 'not', 'any', 'can', 'cannot', "can't", 'could', 'never', 'test', 'tests', 'kill',
  'kills', 'killed', 'survive', 'survives', 'survived', 'unkillable', 'catch', 'catches', 'caught',
  'by', 'so', 'and', 'or', 'of', 'to', 'because', 'behaviour', 'behavior', 'change', 'changes', 'same',
  'at', 'all', 'in', 'on', 'for', 'with', 'here', 'there', 'ever', 'one', 'we', 'i', 'found', 'find',
  'none', 'nothing', 'do', 'does', 'did', 'has', 'have', 'would', 'will', 'possible', 'really', 'simply',
]);

/**
 * What is wrong with the equivalent clause of a `mutations:` line, as messages.
 * @param {string | undefined} count  the number before `equivalent`, undefined when there is no clause
 * @param {string | undefined} list   the text inside the parentheses
 */
export function equivalentErrors(count, list) {
  if (count === undefined) return [];
  const n = Number(count);
  const how = 'Write `<n> equivalent (<name>: <reason>; <name>: <reason>)`, one entry per mutant, as the mutation runner prints it.';
  if (n === 0) return ['`mutations:` says `0 equivalent`: leave the clause out when no mutant is equivalent.'];
  const entries = (list ?? '').split(';').map((s) => s.trim());
  const errors = [];
  if (entries.length !== n) {
    errors.push(`\`mutations:\` counts ${n} equivalent mutant(s) and names ${entries.length}; each one needs its own entry. ${how}`);
  }
  const seen = new Set();
  for (const e of entries) {
    const m = /^([^\s:;]+)\s*:\s*(.*)$/.exec(e);
    if (!m) {
      errors.push(`\`${e || '<empty>'}\` is not \`<name>: <reason>\`. ${how}`);
      continue;
    }
    const [, name, reason] = m;
    // Names compare without case: `M1` and `m1` are one mutant to a reader.
    if (seen.has(name.toLowerCase())) errors.push(`the equivalent mutant \`${name}\` is named twice.`);
    seen.add(name.toLowerCase());
    // Only words with a letter count: backticks, `_` or digits alone name nothing (code-review round 1).
    const words = reason.toLowerCase().split(/[^\p{L}\p{N}'_`]+/u).map((w) => w.replace(/`/g, '')).filter((w) => /\p{L}/u.test(w));
    if (words.length < EQUIVALENT_REASON_MIN_WORDS || words.every((w) => RESULT_WORDS.has(w))) {
      errors.push(
        `the reason for \`${name}\` (\`${reason || '<empty>'}\`) does not name why the mutant cannot change behaviour.`,
        `Name the structure it follows from, in at least ${EQUIVALENT_REASON_MIN_WORDS} words — what makes the mutated line`,
        'unreachable or its result identical — not the result ("no test kills it").',
      );
    }
  }
  return errors;
}

/**
 * ⭐ THE MODEL OF THE SECURITY ROUND.
 *
 * The rule is that a security round runs on Opus, on Fable when Opus answers 429, and never on
 * Sonnet. Before this the line said only WHERE the round came from, so `own round, no findings`
 * passed whatever ran it, and the only check left was a person asking each author.
 *
 * So the line names the model, and the vocabulary is an ALLOW list of the two that the rule
 * accepts, not a deny list of `sonnet`: a deny list passes `haiku`, `gpt`, `sonet` and every name
 * the rule never heard of. A missing model is refused on the same grounds as a wrong one — an
 * unnamed model is the state this field existed to end. ⚠ That holds for `origin unclear` too:
 * not knowing WHOSE round it was is an honest answer the field keeps; not knowing what model ran
 * it means the round cannot be shown to meet the rule, and the way out is an own round on Opus.
 *
 * What it cannot do: prove the name is true. It makes the claim falsifiable and turns a Sonnet
 * round under an `opus` label into a deliberate statement rather than a silence.
 *
 * THE TRANSITION, as for the `delta:` range and the other fields added later: a PR whose merge
 * base predates this function is not held to the model; merging main into it brings it under
 * the rule.
 */
export const SECURITY_MODEL_MARK = 'export function ' + 'securityModelErrors(';
/** The longest `security:` line read; see the cap where the line is parsed. */
export const SECURITY_LINE_MAX = 300;
/**
 * A model name as a word, allowed or not: what a `leaning on` reference may not contain. The names
 * here are the families a round could run on; a reference that needs one is naming a second model.
 */
const MODEL_WORD = /(?<![\p{L}\p{N}])(opus|fable|sonnet|haiku)(?![\p{L}\p{N}])/iu;
/** A model in parentheses before the next comma — the shape of a model that landed in the result half. */
const MODEL_IN_PARENS_BEFORE_COMMA = /^[^,()]*\(\s*(opus|fable|sonnet|haiku)\s*\)\s*,/i;
/** The models a security round may run on. */
export const SECURITY_MODELS = ['opus', 'fable'];

/**
 * What is wrong with the model named in a `security:` line, as messages.
 * @param {string | undefined} model  the text inside the parentheses, or undefined when there were none
 * @param {string} line               the line as written, for the message
 */
export function securityModelErrors(model, line) {
  const named = (model ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
  if (SECURITY_MODELS.includes(named)) return [];
  const head = named
    ? `\`${line}\` names the model \`${named}\`; a security round runs on \`opus\`, or \`fable\` when Opus answers 429.`
    : `\`${line}\` names no model; write it in parentheses after the origin: \`own round (opus), no findings\`.`;
  return [
    head,
    'A round on Sonnet or any other model does not meet the rule — run the security round again on Opus',
    'and write that one. If you do not know which model ran the round, the same applies.',
  ];
}

/** Whether this branch's merge base predates the model in `security:`. Unreadable or no base: it does not. */
export function securityModelPredates({ base, read }) {
  if (!base) return false;
  try {
    const self = read(base, UX_SELF_PATH);
    return self === null || !self.includes(SECURITY_MODEL_MARK);
  } catch {
    return false;
  }
}

/** Whether this branch's merge base predates the range rule. Unreadable or no base: it does not. */
export function deltaPredates({ base, read }) {
  if (!base) return false;
  try {
    const self = read(base, UX_SELF_PATH);
    return self === null || !self.includes(DELTA_LINE_MARK);
  } catch {
    return false;
  }
}

/**
 * What is wrong with `delta: clean on <from>..<to>` for this head, as messages. `git` answers:
 * `shallow()`, `full(rev)` (a full commit id, or a throw), `isAncestor(a, b)`,
 * `firstParents(a, b)` (the commits of `a..b` along the first parent, newest first, each
 * `{ sha, parents }`) and `cleanMerge(sha, parents)`. Any throw is "cannot be checked".
 * `rewrite`: the line carried `DELTA_REWRITE_SUFFIX`; see there for what is not checked then.
 */
export function deltaRangeErrors({ from, to, head, tip, git, word = 'clean', rewrite = false }) {
  const line = `\`delta: ${word} on ${from}..${to}${rewrite ? DELTA_REWRITE_SUFFIX : ''}\``;
  const cannot = (what, e) => [
    `${line} cannot be checked: ${what}${e === undefined ? '' : ` (${e instanceof Error ? e.message.split('\n')[0] : String(e)})`}.`,
    'A range this check cannot read is not a covered one.',
  ];
  const redo = (h) => `Run the delta round to the head and write \`delta: ${word} on <from>..${h.slice(0, 12)}\`.`;
  if (!head) return cannot('there is no `--head` to compare it with');
  if (!tip) return cannot('there is no `--base-tip` to tell a merge of the base branch from any other');
  let f, t, h;
  try {
    if (git.shallow()) return cannot('this checkout is shallow, so commits may be missing from it');
    h = git.full(head);
  } catch (e) { return cannot('the head is not a commit this checkout has', e); }
  const gone = 'After a rebase or a force-push the old commits are gone: run the delta round on the new commits and name that range.';
  try { f = git.full(from); } catch (e) {
    // A rewrite's old head is normally absent here (never pushed): absent is expected, not a refusal.
    if (!rewrite) return [...cannot(`\`${from}\` is not a commit this checkout has`, e), gone];
    f = null;
  }
  try { t = git.full(to); } catch (e) { return [...cannot(`\`${to}\` is not a commit this checkout has`, e), gone]; }
  if (f === t) return [`${line} is an empty range: a round over no commits covered nothing.`];
  if (f !== null) {
    // A rewritten-away head is not in the head's history. The head's history is the one question:
    // a start in `<to>`'s history is in the head's too, because the end check below requires
    // `<to>` there, and with `<to>` off the head that check refuses the range in its own words.
    const other = rewrite ? 'the head' : `\`${to}\``;
    try {
      if (rewrite && git.isAncestor(f, h)) return [`${line}: \`${from}\` is in this head's history, so nothing was rewritten. Drop \`${DELTA_REWRITE_SUFFIX.trim()}\` and write \`delta: ${word} on ${from}..${to}\`.`];
      if (!rewrite && !git.isAncestor(f, t)) return [`${line}: \`${from}\` is not an ancestor of \`${to}\`, so this is not a range of this branch. ${redo(h)}`];
    } catch (e) { return cannot(`git could not relate \`${from}\` and ${other}`, e); }
  }
  let chain;
  try {
    if (!git.isAncestor(t, h)) return [`${line} ends at a commit that is not in this head's history. ${redo(h)}`];
    chain = git.firstParents(t, h);
  } catch (e) { return cannot(`git could not walk from \`${to}\` to the head`, e); }
  let next = h;
  for (const c of chain) {
    if (c.sha !== next) return cannot(`the first-parent walk from the head broke at ${c.sha.slice(0, 12)}`);
    const id = c.sha.slice(0, 12);
    if (c.parents.length === 1) return [`commit ${id} comes after the delta range and changes this branch; the round never read it. ${redo(h)}`];
    if (c.parents.length !== 2) return [`commit ${id} after the delta range merges ${c.parents.length - 1} branches at once; only a merge of the base branch may follow the range. ${redo(h)}`];
    try {
      if (!git.isAncestor(c.parents[1], tip)) return [`commit ${id} after the delta range merges a branch that is not the base branch, so its content was never reviewed here. ${redo(h)}`];
      if (!git.cleanMerge(c.sha, c.parents)) return [`commit ${id} after the delta range is a merge whose result is not git's own merge of its parents (a conflict resolved by hand, an edit inside the merge, or a merge this runner's git would make differently). ${redo(h)}`];
    } catch (e) { return cannot(`git could not read the merge ${id}`, e); }
    next = c.parents[0];
  }
  if (next !== t) return cannot(`the first-parent walk from the head does not reach \`${to}\``);
  return [];
}

/**
 * A file at a commit, for `uxOwed`: its text, `null` when the commit has no such path, and a throw
 * when the commit itself cannot be read — a missing object must not read as "the file is absent",
 * which would turn a shallow clone into a pass. `cat-file`, never `diff`: no driver runs.
 */
function gitRead(sha, path) {
  const git = (...a) => execFileSync('git', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
  // `ls-tree` answers "is the path in this tree" with an empty listing and THROWS when it cannot
  // open the commit or the tree; `cat-file -e <sha>:<path>` fails for both, so its catch turned
  // an unreadable object into "absent". `--full-tree`: without it the path is taken relative to
  // the cwd, and a run from a subdirectory would find nothing anywhere. `--literal-pathspecs`: a
  // name starting with `:(` is a name, not pathspec magic.
  if (git('--literal-pathspecs', 'ls-tree', '--full-tree', `${sha}`, '--', path) === '') return null;
  return git('cat-file', 'blob', `${sha}:${path}`);
}

/** git's empty tree: an attribute source with no attributes in it. */
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

/** The commit graph `deltaRangeErrors` reads, from the git in the working directory. */
function gitGraph() {
  // `GIT_NO_REPLACE_OBJECTS`: a `refs/replace/*` left in the checkout (a persistent runner keeps
  // one) rewrites parents, and with them every ancestry answer below.
  const env = { ...process.env, GIT_NO_REPLACE_OBJECTS: '1' };
  const git = (...a) => execFileSync('git', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024, env });
  // `git merge-base --is-ancestor` and `git merge-tree` answer "no" with exit status 1 and
  // fail with any other; only the 1 is an answer.
  const answer = (fn) => { try { fn(); return true; } catch (e) { if (e && e.status === 1) return false; throw e; } };
  return {
    shallow: () => git('rev-parse', '--is-shallow-repository').trim() !== 'false',
    full: (rev) => git('rev-parse', '--verify', '--quiet', '--end-of-options', `${rev}^{commit}`).trim(),
    isAncestor: (a, b) => answer(() => git('merge-base', '--is-ancestor', a, b)),
    firstParents: (a, b) => git('rev-list', '--first-parent', '--parents', `${a}..${b}`)
      .split('\n').filter(Boolean).map((l) => { const [sha, ...parents] = l.split(' '); return { sha, parents }; }),
    cleanMerge: (sha, parents) => {
      let tree = '';
      // Attributes from the empty tree, not the checkout: a `.gitattributes` the branch brings
      // (`* merge=union`) would turn a conflict into a "clean" merge of both sides.
      if (!answer(() => { tree = git(`--attr-source=${EMPTY_TREE}`, 'merge-tree', '--write-tree', '--no-messages', ...parents).split('\n')[0].trim(); })) return false;
      return tree === git('rev-parse', `${sha}^{tree}`).trim();
    },
  };
}

/**
 * The marker of the OTHER repo's checkout: lynox-pro keeps its hosting package here, and this
 * repo has no such directory. Its presence at the top of the checkout means this script was run
 * from a pro checkout, where it would judge a pro body by core's rules.
 */
export const OTHER_REPO_MARKER = 'packages/managed';

/**
 * Refuse a run this script cannot judge. Returns the reasons, empty when the run is fine.
 *
 * Each repo ships its own `gate-record.mjs`, and the two differ in rules only one of them runs:
 * here the public-body rules, in lynox-pro its own rules for `closes:` ids, and in both their
 * own `SECURITY_PATHS`. Run against the other repo's body, either script answered `ok` for rules
 * it never ran, among them a missing security round. The CI runs
 * each repo's own script, so the wrong-repo run only misled a local preflight — the step where an
 * author decides to push, and here the push publishes the body.
 *
 * `--base` and `--base-tip` must not be a local branch name: a local `main` lags `origin/main`,
 * and the rules this script reads at the base (`ux:`, the `delta:` range) then come from an old
 * script. That happened three times with `--base main` and answered with a retired rule.
 *
 * `tops` are the checkouts the run reads, empty when the working directory is in none; `exists`,
 * `headKnown` and `localBranch` are injected so the CLI test can run them against a real checkout.
 * The head check is the second signal: a body names its own repo's head, and that commit does not
 * exist in the other repo's clone, so it also catches the right script run on the other repo's body.
 */
export function wrongRunErrors({ tops, exists, head = '', headKnown, base = '', baseTip = '', localBranch }) {
  const errors = [];
  const fix = 'Run this repo\'s script from its own checkout, with the bases the CI uses: `--base "$(git merge-base origin/main HEAD)" --base-tip origin/main`.';
  if (tops.length === 0) {
    errors.push(`this run is not inside a git checkout, so this script cannot tell which repo the body belongs to, and it cannot read the base or the head. ${fix}`);
  }
  for (const top of tops) {
    if (exists(join(top, OTHER_REPO_MARKER))) {
      errors.push(`this checkout (${top}) is lynox-pro's: it has \`${OTHER_REPO_MARKER}\`. This script is lynox's and does not run lynox-pro's own rules (\`closes:\` ids, its security paths), so its \`ok\` would mean nothing. Run lynox-pro's own script from that checkout: \`node scripts/gate-record.mjs …\`.`);
    }
  }
  if (tops.length > 0 && head && !headKnown(head)) {
    errors.push(`\`--head ${head}\` is not a commit in this checkout. Either the body belongs to the other repo (run that repo's script from its checkout), or this checkout lacks the commit (fetch it first).`);
  }
  for (const [flag, value] of [['--base', base], ['--base-tip', baseTip]]) {
    if (value && localBranch(value)) {
      errors.push(`\`${flag} ${value}\` resolves through a local branch, which can lag the remote; the rules read at the base would then come from an old script. ${fix}`);
    }
  }
  return errors;
}

/** The top directory of the checkout the working directory is in, or null when it is in none. */
function checkoutTop() {
  try {
    return execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null;
  } catch {
    return null;
  }
}

/** Whether `rev` names a commit in the checkout. */
function isKnownCommit(rev) {
  try {
    execFileSync('git', ['cat-file', '-e', `${rev}^{commit}`], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether `rev` resolves through a local branch: `main`, `heads/main` and `refs/heads/main` all
 * do. A suffix (`main~1`, `main^0`) hides the ref from `--symbolic-full-name`, so the name before
 * the first `~`, `^` or `@` is asked too. `HEAD` on a checked-out branch resolves through it and
 * is refused as well, and so is `@`, its shorthand (detached, neither is); no caller passes them,
 * and the CI passes SHAs.
 */
function isLocalBranch(rev) {
  const ask = (r) => {
    try {
      return execFileSync('git', ['rev-parse', '--symbolic-full-name', r], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim().startsWith('refs/heads/');
    } catch {
      return false;
    }
  };
  // `@` alone is git's shorthand for `HEAD`, so an empty name before the suffix asks `HEAD`.
  return ask(rev) || ask(rev.split(/[~^@]/)[0] || 'HEAD');
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const top = checkoutTop();
  const wrong = wrongRunErrors({
    tops: top ? [top] : [],
    exists: existsSync,
    head: args.head || '',
    headKnown: isKnownCommit,
    base: args.base || '',
    baseTip: args['base-tip'] || '',
    localBranch: isLocalBranch,
  });
  if (wrong.length > 0) {
    for (const e of wrong) console.log(`::error::${MARK}: ${commandText(e)}`);
    process.exitCode = 2;
    return;
  }
  // In CI the body and title come from the event payload FILE (`--event-file "$GITHUB_EVENT_PATH"`),
  // not from the step's `env`: Actions prints a step's env block, values included, into the log,
  // and this repo's logs are public. `--body-file` stays for a local preflight run.
  const event = args['event-file'] ? readEventPr(args['event-file']) : null;
  const body = event ? event.body : args['body-file'] ? readFileSync(args['body-file'], 'utf-8') : '';
  const title = event ? event.title : args['title-file'] ? readFileSync(args['title-file'], 'utf-8') : '';
  const commits = args['commits-file'] ? parseCommits(readFileSync(args['commits-file'], 'utf-8')) : [];
  const files = args['files-file']
    ? readFileSync(args['files-file'], 'utf-8').split('\n').map((s) => s.trim()).filter(Boolean)
    : [];
  // The visibility of the repo this record will be published in. The property comes from the
  // event payload via the workflow (`REPO_PRIVATE`), the slug from Actions' own env as a second,
  // independent source, and `--repo-visibility` is the local override for a preflight run — where
  // neither exists and the answer would otherwise be `unknown`, i.e. the strict case.
  const visibility = repoVisibility({
    privateFlag: process.env.REPO_PRIVATE,
    repoSlug: process.env.GITHUB_REPOSITORY,
    explicit: args['repo-visibility'],
  });
  const ux = uxOwed({ files, base: args.base || '', head: args.head || '', read: gitRead });
  const agentAwareness = agentAwarenessOwed({ files, base: args.base || '', head: args.head || '', read: gitRead });
  const delta = {
    predates: deltaPredates({ base: args.base || '', read: gitRead }),
    check: (from, to, word, rewrite) => deltaRangeErrors({ from, to, word, rewrite, head: args.head || '', tip: args['base-tip'] || '', git: gitGraph() }),
  };
  const securityModel = { predates: securityModelPredates({ base: args.base || '', read: gitRead }) };
  const capRound = { predates: capRoundPredates({ base: args.base || '', read: gitRead }) };
  const verdict = evaluate({ body, title, commits, head: args.head ?? '', files, author: args.author ?? '', visibility, ux, delta, securityModel, agentAwareness, capRound });

  // Every printed line passes one of these two, so text from the pull request cannot start a
  // workflow command of its own.
  for (const n of verdict.notes ?? []) logLines(n);
  for (const w of verdict.warnings ?? []) console.log(`::warning::${MARK}: ${commandText(w)}`);
  for (const n of verdict.notices ?? []) console.log(`::notice::${MARK}: ${commandText(n)}`);
  if (verdict.ok) {
    console.log(`${MARK}: ok`);
    return;
  }
  for (const e of verdict.errors) console.log(`::error::${MARK}: ${commandText(e)}`);
  process.exitCode = 1;
}

// Run only when invoked directly, so the tests can import `evaluate` without the
// CLI setting an exit code on them.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
