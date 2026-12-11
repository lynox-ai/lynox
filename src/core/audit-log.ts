/**
 * The actor trail: who did what through a mandate (PRD customer-granted-operator-access §3.6).
 *
 * One row per step, never changed afterwards (engine.db v22 refuses an UPDATE). A write leaves
 * two rows joined by `correlation_id`: `attempt` before it runs and its outcome after. A row
 * names the actor, the act and its target — never content: no body, no query string, no
 * message text.
 *
 * Write-only but for one read: the name a mandate was shown under ({@link AuditLog.displayNameOf}),
 * for the owner's approval list, which names who set up a mail. No row's act, target or time is
 * read here: the trail never reaches the model's context, and the owner's view of it is a
 * separate piece. Tests read the table directly.
 *
 * Fail-closed is the CALLER's rule: `record` throws when the row cannot be written, and every
 * writer for a mandate turns that into a refusal before the act runs.
 */
import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { isOwnerPrincipal, type RequestPrincipal } from './request-principal.js';
import { effectiveWriteMethod, isReadMethod } from './outbound-write.js';
import { oneLineForLog } from './profile-value-shape.js';
import { maskSecretPatterns } from './secret-store.js';
import { currentPlanRun, currentWorkflowRun } from './plan-run-context.js';

/**
 * - `attempt` — about to run; written first, and the act does not run without it.
 * - `done` / `refused` / `failed` — a request's outcome, read from its answer: 2xx, another
 *   answer below 500, or a 5xx or none (it did not end cleanly; the answer does not tell
 *   whether a part of it happened).
 * - `returned` / `failed` — a tool call's outcome: it returned a result, or it threw. A
 *   returned call is not called done: the result is the tool's own text, and a tool that
 *   asks before it sends returns one when the answer was no. A write inside the instance
 *   (`instance-trail.ts`) uses the same two for one wrapped block of a handler: the block
 *   returned or threw. Neither says what was written. An attempt without an outcome row was
 *   tried, its outcome unknown (the process ended in between), and never reads as written.
 * - `read` — a mandate read through a route (D15): one row, written before the answer, and
 *   the read is not answered without it. A read has no outcome row.
 */
export type AuditPhase = 'attempt' | 'done' | 'refused' | 'returned' | 'failed' | 'read';

/**
 * A request's outcome from the status it answered with, `0` for none: `done` for 2xx, `refused`
 * for any other answer below 500, `failed` for a 5xx or no answer. One rule for every writer of
 * request rows, so the same answer reads the same in a mandate's trail and the control plane's.
 */
export function requestOutcomePhase(status: number): 'done' | 'refused' | 'failed' {
  return status >= 200 && status < 300 ? 'done' : status === 0 || status >= 500 ? 'failed' : 'refused';
}

/** Actors that are not a request principal: the control plane on a provisioned instance. */
export type AuditActorKind = 'cp-migration';

export interface AuditEntry {
  readonly principal: RequestPrincipal;
  /** What was done, e.g. `trigger.run`, `trigger.delete`, `http_request:POST`. */
  readonly action: string;
  /** What it was done to: an id, or method host path. Never content. */
  readonly target?: string | undefined;
  readonly phase: AuditPhase;
  readonly correlationId: string;
  readonly runId?: string | undefined;
  readonly requestId?: string | undefined;
  /** Who acted, when the principal does not say it (the migration token acts as the owner). */
  readonly actorKind?: AuditActorKind | undefined;
  /** When the act happened, for a row written later than that (cp-trail.ts). Absent: now. */
  readonly at?: string | undefined;
  /**
   * The plan run the row belongs to, for a row written outside the run's async context (its own
   * end row). Absent: the run this code runs in (`currentPlanRun`, else a workflow run started in
   * a chat, `currentWorkflowRun`), if any.
   */
  readonly planRun?: string | undefined;
  /**
   * For a mandate's write to a Google file, folder or calendar: whether the owner had named every
   * one of them when the write was tried. Absent where the call names no such target.
   */
  readonly targetNamed?: boolean | undefined;
}

/**
 * The form of the rows this code writes, in `trail_form`. A row without it was written before the
 * owner's view of the trail existed, and the view does not show it: rows from that time could name
 * a person for reads a plan made after that person's access had ended.
 */
export const TRAIL_FORM = 1;

/** Bounds on what a row holds, so a model-chosen value cannot grow the table without limit. */
const ACTION_MAX = 120;
/** Exported for writers that fit a list into a row (cp-trail.ts). */
export const TARGET_MAX = 400;

/** The read behind {@link AuditLog.displayNameOf}. Its shape matches the partial index
 *  `idx_audit_log_mandate_display` (engine.db v55), so it never walks the whole trail. */
export const DISPLAY_NAME_SQL =
  'SELECT actor_display FROM audit_log WHERE mandate_id = ? AND actor_display IS NOT NULL ORDER BY id DESC LIMIT 1';

/** The reads behind {@link AuditLog.mandatePrincipalOf}: a row with a name first, on the partial
 *  index above; else any row of the grant, on `idx_audit_log_mandate` (engine.db v70). */
const MANDATE_PERSON_NAMED_SQL =
  'SELECT actor_email, actor_display FROM audit_log WHERE mandate_id = ? AND actor_display IS NOT NULL ORDER BY id DESC LIMIT 1';
export const MANDATE_PERSON_ANY_SQL =
  'SELECT actor_email, actor_display FROM audit_log WHERE mandate_id = ? AND actor_email IS NOT NULL ORDER BY id DESC LIMIT 1';

/** The action of the row a revoked grant leaves in its person's trail. */
export const MANDATE_REVOKED_ACTION = 'mandate:revoke';

export class AuditLog {
  private readonly insert: Database.Statement;
  private displayName: Database.Statement | undefined;
  private personNamed: Database.Statement | undefined;
  private personAny: Database.Statement | undefined;

  constructor(private readonly db: Database.Database) {
    this.insert = db.prepare(
      `INSERT INTO audit_log (ts, actor_kind, actor_email, actor_display, mandate_id, action, target, phase, correlation_id, run_id, request_id, recorded_at, plan_run, trail_form, target_named)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
  }

  /**
   * The name the grant's latest row that carries one was shown under, or null when no row of
   * that grant carries a name. Only the name: nothing else of the row is read.
   */
  displayNameOf(mandateId: string): string | null {
    this.displayName ??= this.db.prepare(DISPLAY_NAME_SQL);
    const r = this.displayName.get(mandateId) as { actor_display: string } | undefined;
    return r === undefined ? null : r.actor_display;
  }

  /**
   * The person of a grant as its latest row names them: address and, when a row carries one, the
   * name. Null when the grant has no row with an address: it never acted here, so the trail has
   * no person to put anything under.
   */
  mandatePrincipalOf(mandateId: string): RequestPrincipal | null {
    this.personNamed ??= this.db.prepare(MANDATE_PERSON_NAMED_SQL);
    this.personAny ??= this.db.prepare(MANDATE_PERSON_ANY_SQL);
    type Row = { actor_email: string | null; actor_display: string | null };
    const r = (this.personNamed.get(mandateId) as Row | undefined) ?? (this.personAny.get(mandateId) as Row | undefined);
    if (r === undefined || r.actor_email === null) return null;
    return { kind: 'mandate', email: r.actor_email, mandateId, ...(r.actor_display !== null ? { display: r.actor_display } : {}) };
  }

  /** Append one row. Throws when it cannot be written; the caller refuses the act then. */
  record(entry: AuditEntry): void {
    const p = entry.principal;
    // `recorded_at` is when the row is written, `ts` when the act happened: the same instant for
    // every row but one written late (cp-trail.ts), which `recorded_at ≠ ts` gives away unless
    // both fall in the same millisecond.
    const recordedAt = new Date().toISOString();
    this.insert.run(
      entry.at ?? recordedAt,
      entry.actorKind ?? p.kind,
      p.kind === 'mandate' ? p.email : null,
      p.kind === 'mandate' ? (p.display ?? null) : null,
      p.kind === 'mandate' ? (p.mandateId ?? null) : null,
      oneLineForLog(entry.action, ACTION_MAX),
      entry.target === undefined ? null : oneLineForLog(entry.target, TARGET_MAX),
      entry.phase,
      entry.correlationId,
      entry.runId ?? null,
      entry.requestId ?? null,
      recordedAt,
      entry.planRun ?? currentPlanRun(p) ?? currentWorkflowRun(p) ?? null,
      TRAIL_FORM,
      entry.targetNamed === undefined ? null : entry.targetNamed ? 1 : 0,
    );
  }
}

/**
 * The row a revoke leaves in the revoked person's trail, so the owner sees when the access ended
 * there and which reads came before it. Written when the instance learns of the revoke, which is
 * after the owner's click by however long the control plane takes to tell it; reads in between
 * stand before this row, and none after it (a revoked session is refused before its read row, and a
 * change is asked again before its attempt row, so one whose body was still arriving does not run).
 * False when the grant never acted here: there is no person in the trail to put it under.
 * Throws when the row cannot be written.
 */
export function recordMandateRevoked(log: AuditLog, mandateId: string): boolean {
  const principal = log.mandatePrincipalOf(mandateId);
  if (principal === null) return false;
  log.record({ principal, action: MANDATE_REVOKED_ACTION, phase: 'done', correlationId: newCorrelationId() });
  return true;
}

export function newCorrelationId(): string {
  return randomUUID();
}

/** A path segment that reads as a key rather than a name: long, letters and digits mixed. */
const OPAQUE_SEGMENT = /^(?=[^/]*[0-9])(?=[^/]*[A-Za-z])[^/]{16,}$/;

/**
 * Where an HTTP write goes, as a row may name it: method, host and path. No userinfo, no
 * query, no fragment — those carry tokens and content. The path can carry one too (a
 * webhook URL, `/bot<token>/`), so a segment that reads as a key is replaced, and known
 * secret shapes are masked over the path. A key that is short, or letters only,
 * stays readable: the row records where a write went, and a path is mostly names. A segment
 * that holds an address is replaced whole (`holdsAddress`), and so is the one after a literal
 * `search` segment: a search text is content, a name is not. A search text written any other
 * way into a path is not recognised. A URL that does not parse is named as such rather than
 * echoed.
 */
export function httpTarget(method: string, url: string): string {
  try {
    const u = new URL(url);
    // The host is never masked: where a write went is what the row is for, and a long domain
    // label must not read as a key and vanish from it.
    const segments = u.pathname.split('/');
    const path = segments
      .map((seg, i) => (holdsAddress(textOf(decodePieces(seg))) ? ADDRESS_PLACEHOLDER
        : i > 0 && isSearchSegment(segments[i - 1]!) ? SEARCH_PLACEHOLDER
        : OPAQUE_SEGMENT.test(seg) ? '<key>' : seg))
      .join('/');
    return `${method} ${u.host}${maskSecretPatterns(path, { includeGeneric: true })}`;
  } catch {
    return `${method} <unparsed url>`;
  }
}

/**
 * Characters that would let a target pose as something it is not, escaped wherever the actor's
 * text is written into a row: the escape sign itself, the query and fragment marks, `&` and `=`,
 * and every control, format and line or paragraph separator (bidi overrides among them). A `/`
 * is never escaped: the row's own slashes are written between parts, and in a value it is a
 * slash.
 */
const ROW_SHAPING = /[%?#&=\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
const escapeForRow = (s: string): string => s.replace(ROW_SHAPING, (c) => encodeURIComponent(c));

/** A run of the actor's text, undone from its escapes, or an escaped byte that is not UTF-8. */
type Piece = { readonly text: string } | { readonly raw: string };

/** What stands in a row where a path segment or a value held an address. */
export const ADDRESS_PLACEHOLDER = '<address>';

/** How often `holdsAddress` undoes escapes before it stops: a value escaped more often is rare enough. */
const ADDRESS_DECODE_ROUNDS = 4;

/**
 * Whether a text holds an address: an `@`, or the full-width or small at sign a reader of the row
 * takes for one, as sent or with escapes undone, again and again until nothing changes (`%2540`,
 * `%EF%BC%A0`). The whole segment is replaced then, never only the part before or after the sign,
 * so neither the person nor the domain is left in the row. A spelled-out `(at)` is not one.
 */
function holdsAddress(text: string): boolean {
  let t = text;
  for (let round = 0; ; round++) {
    if (/[@\uFF20\uFE6B]/.test(t)) return true;
    if (round === ADDRESS_DECODE_ROUNDS) return false;
    const next = textOf(decodePieces(t));
    if (next === t) return false;
    t = next;
  }
}

/** What stands in a row where a path segment was a search text. */
export const SEARCH_PLACEHOLDER = '<search>';

/** A literal `search` segment, in any case: the segment after it is taken as a search text. */
const isSearchSegment = (seg: string): boolean => textOf(decodePieces(seg)).toLowerCase() === 'search';

/** A segment's text with its escapes undone; a byte that is not UTF-8 adds nothing. */
const textOf = (pieces: readonly Piece[]): string => pieces.map((p) => ('text' in p ? p.text : '')).join('');

/** Undo every escape. A byte that does not start valid UTF-8 stays a `raw` piece, as sent. */
function decodePieces(s: string): Piece[] {
  const out: Piece[] = [];
  let at = 0;
  for (const m of s.matchAll(/(?:%[0-9A-Fa-f]{2})+/g)) {
    if (m.index > at) out.push({ text: s.slice(at, m.index) });
    const bytes = m[0].match(/%[0-9A-Fa-f]{2}/g)!;
    for (let b = 0; b < bytes.length;) {
      let n = 4;
      for (; n > 0; n--) {
        if (b + n > bytes.length) continue;
        try { out.push({ text: decodeURIComponent(bytes.slice(b, b + n).join('')) }); break; } catch { /* shorter */ }
      }
      if (n === 0) { out.push({ raw: bytes[b]! }); b += 1; } else b += n;
    }
    at = m.index + m[0].length;
  }
  if (at < s.length) out.push({ text: s.slice(at) });
  return out;
}

/**
 * A value with each `/`-separated part that holds an address replaced whole. For a name a writer
 * puts into a row that may be an address (a mail folder, a calendar's label).
 */
export const withoutAddresses = (value: string): string =>
  value.split('/').map((part) => (holdsAddress(part) ? ADDRESS_PLACEHOLDER : part)).join('/');

/** How many `/`-separated pieces the undone text of these segments holds (an encoded slash splits one). */
const piecesOf = (parts: ReadonlyArray<readonly unknown[]>): number => parts.reduce((n, sub) => n + sub.length, 0);

/**
 * The masked row, escaped. With `kept` (the pieces before and after a segment written as sent),
 * that segment's pieces are joined by an encoded slash, so its masked rest stays one segment
 * and the view never reads its first piece as the id: `<id>%2F<key>` was not a read of `<id>`.
 * The pieces around it are a route's fixed words, which no mask touches; if a mask did join
 * across them, the row is written as without `kept`.
 */
function maskedPath(masked: string, kept: { readonly before: number; readonly after: number } | undefined): string {
  const pieces = masked.split('/');
  if (kept === undefined || pieces.length < kept.before + kept.after + 1) return pieces.map(escapeForRow).join('/');
  const end = pieces.length - kept.after;
  return [
    ...pieces.slice(0, kept.before).map(escapeForRow),
    pieces.slice(kept.before, end).map(escapeForRow).join('%2F'),
    ...pieces.slice(end).map(escapeForRow),
  ].join('/');
}

/**
 * What a read row names as its target: the request's own path on this instance, plus the query
 * parameters the route declares as naming what it was asked for (`path=`, `threadId=`), each as
 * sent (an empty one too), and no other query value. Ids stay readable, unlike in `httpTarget`:
 * which thread, file or contact was asked for is what the row is for, and these are the
 * instance's own names, not a third party's keys. An address is the exception: a path segment,
 * or a part of a value between slashes, that holds one is replaced whole (`holdsAddress`).
 *
 * The row is written by the actor it records, so the text is read twice:
 * - to FIND a secret: every escape undone, an encoded slash as a slash, a byte that is not UTF-8
 *   as U+FFFD (a boundary, so a key behind it is still a key). When a known secret shape is
 *   there, the row is that text, masked, then escaped; it no longer tells an encoded slash from
 *   a plain one, which matters less than the key;
 * - to WRITE the row otherwise: every escape undone, then re-escaped where it could shape the
 *   row, so a path cannot pose as a query, a value cannot add a pair, `%2F` and `%252F` stay
 *   apart, and an escaped byte that is not UTF-8 is written as sent.
 * A double-encoded key (`%2573…`) is undone once only, as the handler undoes it.
 *
 * `asSent` is the index of a path segment its handler reads as sent, without undoing its escapes
 * (a route's id, `readSegmentAsSent`). That segment is written as sent, its escape signs escaped,
 * so the row names the id the handler looked up: `%61bc` asks for `%61bc`, not for `abc`, and the
 * view does not name `abc` for a read that was answered 404. It is still read undone to find a
 * secret or an address, and the row is masked once more as written. In a masked row that segment
 * stays one segment (`maskedPath`), and so does `oneSegment`, a segment written undone that the
 * view reads a name from (a contact's): `Anna%2F<key>` is not a read of `Anna`.
 */
export function requestPathTarget(pathname: string, identifiers: ReadonlyArray<readonly [string, string]> = [], asSent?: number, oneSegment?: number): string {
  const mask = (s: string): string => maskSecretPatterns(s, { includeGeneric: true });
  const segments = pathname.split('/');
  const addressed = segments.map((segment) => segment.split(/%2F/i).some((piece) => holdsAddress(textOf(decodePieces(piece)))));
  const parts = segments.map((segment, i) => (addressed[i] === true ? [[{ text: ADDRESS_PLACEHOLDER }]] : segment.split(/%2F/i).map(decodePieces)));
  const found = parts.map((sub) => sub.map((pieces) => pieces.map((p) => ('text' in p ? p.text : '\uFFFD')).join('')).join('/')).join('/');
  const masked = mask(found);
  const kept = asSent !== undefined && addressed[asSent] !== true ? asSent : undefined;
  // The segment a masked row keeps as one: the one written as sent, else the one the view reads a
  // name from. An address there is one piece already (its placeholder), so joining it changes nothing.
  const joined = kept ?? oneSegment;
  const path = masked !== found
    ? maskedPath(masked, joined === undefined ? undefined : { before: piecesOf(parts.slice(0, joined)), after: piecesOf(parts.slice(joined + 1)) })
    // Masked once more as written: a shape the undone text broke (`\b` before an escaped letter) may stand whole in it.
    : mask(parts.map((sub, i) => (i === kept
      ? escapeForRow(segments[i] ?? '')
      : sub.map((pieces) => pieces.map((p) => ('text' in p ? escapeForRow(p.text) : p.raw)).join('')).join('%2F'))).join('/'));
  const query = identifiers.map(([name, value]) => `${name}=${escapeForRow(mask(withoutAddresses(value)))}`).join('&');
  return query === '' ? path : `${path}?${query}`;
}

/**
 * What a read row names as its target when the target is not a URL: an account, a folder, a
 * document id, written as `name=value` pairs in the order given, an absent value left out.
 * Each value is the actor's text, so it is masked for secret shapes and escaped where it could
 * shape the row — a value cannot add a pair or pose as a query. Only identifiers belong here,
 * never content and never a search text.
 */
export function namedTarget(pairs: ReadonlyArray<readonly [string, string | number | undefined]>): string {
  return pairs
    .filter((p): p is readonly [string, string | number] => p[1] !== undefined && p[1] !== '')
    .map(([name, value]) => `${name}=${escapeForRow(maskSecretPatterns(String(value), { includeGeneric: true }))}`)
    .join(' ');
}

/** The fixed text a mandate's act gets when its trail cannot be written. */
export const AUDIT_UNAVAILABLE = 'Refused: this act cannot be recorded in the instance\'s log right now, and in this session nothing that writes outside the instance runs unrecorded. Nothing was sent.';

/** The fixed text a mandate's write inside the instance gets when its row cannot be written
 *  (`instance-trail.ts`). Not `AUDIT_UNAVAILABLE`: nothing was to be sent. It tells the model
 *  not to retry, since every later write of the call is refused too, and names the ways a user
 *  is left with; the owner is the one who writes without a row, which the mandate knows anyway. */
export const INSTANCE_WRITE_UNRECORDED = 'Not made: this change cannot be recorded in the instance log right now, so nothing was changed. Do not retry it in this run. If a user is in this conversation, tell them in one sentence that the change was not made and that they can try again later or ask the owner of this instance to make it.';

/** The fixed text a mandate's read gets when its row cannot be written. */
export const AUDIT_UNAVAILABLE_READ = 'Refused: this read cannot be recorded in the instance\'s log right now, and in this session nothing outside the instance is read unrecorded. Nothing was read.';

/** The same refusal for a read of mail the instance stores (`ToolEntry.storedMailRead`). */
export const AUDIT_UNAVAILABLE_STORED_MAIL_READ = 'Refused: this read cannot be recorded in the instance\'s log right now, and in this session stored mail is not read unrecorded. Nothing was read.';

/** Thrown by an outward-read recorder whose row could not be written: the read must not happen. */
export class OutwardReadUnrecorded extends Error {
  constructor() { super(AUDIT_UNAVAILABLE_READ); this.name = 'OutwardReadUnrecorded'; }
}

/**
 * Records a read outside the instance in the actor trail as a `read` row, for a principal
 * that is not the owner (PRD customer-granted-operator-access §3.9). `null` for the owner,
 * whose reads leave no row. The recorder takes the target — host and path, an action,
 * never content, never a query — and throws `OutwardReadUnrecorded` when the row cannot be
 * written, so the read it stands before does not happen.
 */
export function outwardReadRecorder(
  by: { readonly principal: RequestPrincipal; readonly currentRunId?: string | undefined; readonly toolContext?: { readonly auditLog: AuditLog | null } | undefined },
  action: string,
): ((target: string) => void) | null {
  if (isOwnerPrincipal(by.principal)) return null;
  // Who reads and in which run are fixed now: a session resets `principal` per run.
  const principal = by.principal;
  const runId = by.currentRunId;
  const log = by.toolContext?.auditLog ?? null;
  return (target) => {
    if (log === null) throw new OutwardReadUnrecorded();
    try {
      log.record({ principal, correlationId: newCorrelationId(), action, target, phase: 'read', runId });
    } catch {
      throw new OutwardReadUnrecorded();
    }
  };
}

/**
 * A hop `delegatedRedirects` refused. Its own class so a caller hands the text on as it is:
 * it names the host, and a rewrite keyed on words in the text (`http_request`'s
 * `friendlyBlockMessage`) would read a host such as `session.example` as another reason.
 */
export class DelegatedHopRefused extends Error {
  constructor(message: string) { super(message); this.name = 'DelegatedHopRefused'; }
}

/**
 * The `onRedirect` of a delegated session's call: each hop it follows is a read of its own,
 * recorded as one before it is requested (PRD customer-granted-operator-access §3.9). A hop
 * that a server would act on as a write is not followed under such access — the verb it is
 * sent with, or an override its address or headers carry (`effectiveWriteMethod`, the reading
 * every write gate uses): the session writes only where its write's row points. `undefined`
 * for the owner, whose hops are not recorded.
 */
export function delegatedRedirects(record: ((target: string) => void) | null): ((nextUrl: string, method: string, headers?: Record<string, string>) => void) | undefined {
  if (record === null) return undefined;
  return (nextUrl, method, headers = {}) => {
    const acted = effectiveWriteMethod(method, headers, nextUrl);
    if (!isReadMethod(acted)) {
      throw new DelegatedHopRefused(`Blocked: a redirect a server would act on as a write (${acted ?? 'an override that is not a method'}) is not followed under delegated access. Nothing was sent to ${new URL(nextUrl).hostname}.`);
    }
    record(httpTarget(acted, nextUrl));
  };
}
