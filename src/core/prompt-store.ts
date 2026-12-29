/**
 * Persistent prompt store for resumable ask_user / ask_secret prompts.
 *
 * Stores pending prompts in SQLite so they survive SSE disconnects, page
 * reloads, and thread switches. Answer delivery uses an in-process event bus
 * (no polling). SQLite is the durability layer; the event bus is the latency
 * layer. `waitForAnswer` subscribes before reading so no race between
 * subscribe and answer insertion.
 *
 * Concurrent pending prompts per session are rejected at insert time (partial
 * UNIQUE index in the schema, plus a belt-and-braces check here for clearer
 * errors).
 */

import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { PromptSegment, TabQuestion, SecretOutcome, PromptMeta, PromptOrigin } from '../types/index.js';
import { isConsentKind, type ConsentKind, isConsentAction, type ConsentAction, isConsentDoor, type ConsentDoor } from '../contract/prompt.js';
import { OWNER_PRINCIPAL, isMandateTag, isOwnerPrincipal, mandateIdOf, principalFromTag, principalTag, type RequestPrincipal, grantHasEnded } from './request-principal.js';
import { MandateKeyInputError, mandateCredentialInput, maskCredentialInput, withoutTypedCredentials } from './secret-store.js';
import type { NoticeLanguage } from './notice-language.js';

/**
 * A mandate's helper takes no key in this chat:
 * an answer of theirs that reads as carrying one (`mandateCredentialInput`) is refused before any
 * row stores it. The owner's answers are masked as before.
 */
function refuseMandateKey(by: RequestPrincipal, texts: ReadonlyArray<string | null>): void {
  if (isOwnerPrincipal(by)) return;
  if (texts.some((t) => t !== null && mandateCredentialInput(t) !== null)) throw new MandateKeyInputError();
}

// ── Types ────────────────────────────────────────────────────────────────────

export type PromptType = 'ask_user' | 'ask_secret' | 'connect_mail';
export type PromptStatus = 'pending' | 'answered' | 'expired';
/**
 * Why a question was closed without an answer. An answer that comes too late is told this
 * reason, so the page can say what happened and what to do instead. A row closed before the
 * reasons were written everywhere carries none.
 */
export type PromptClosedReason =
  | 'process_restarted' // the engine restarted, and the run that asked is gone
  | 'timed_out'         // its own time ran out
  | 'run_stopped'       // the run that asked was stopped, or ran past its time limit
  | 'run_taken_over'    // a newer message in the chat took over the stuck run that asked
  | 'thread_deleted'    // the chat it was asked in was deleted
  | 'mandate_ended'     // the access it was asked under ended
  | 'plan_paused'       // its plan was paused, because the access the plan ran under ended
  | 'plan_taken_over'   // the owner took its plan over
  | 'plan_ended'        // its plan was no longer waiting on it, and was run again
  | 'run_lost_scheduled' // the run that asked was lost, and its schedule (a cron or a watch) runs it again
  | 'run_lost_one_shot'  // the run that asked was lost, and no schedule runs the plan again
  | 'superseded';       // a question the agent asked replaced an open onboarding card

export interface PendingPromptRow {
  id: string;
  session_id: string;
  prompt_type: PromptType;
  question: string;
  options_json: string | null;
  questions_json: string | null;
  /** Frame/value segments (v51). NULL = all frame, i.e. every prompt from
   *  before the split and every caller still passing a plain string. */
  segments_json: string | null;
  partial_answers_json: string | null;
  secret_name: string | null;
  secret_key_type: string | null;
  /** JSON-encoded `MailConnectPromptData` for a `connect_mail` prompt — the
   * staged mail-account fields + appPasswordUrl the consent step renders and
   * forwards to POST /api/mail/accounts. NULL for ask_user/ask_secret rows and
   * every pre-v43 row. Never carries a password (the value goes client→route,
   * not through the prompt store). */
  payload_json: string | null;
  /** 1 when a single-question ask_user opted into multi-select pills
   * (meta.multiSelect). NULL for ordinary single-select prompts, tabs, and
   * secrets — and for every pre-v33 row. Lets a reconnect via /pending-prompt
   * restore multi-select instead of degrading to single-select. */
  multi_select: number | null;
  /** JSON-encoded {@link PromptOrigin} — the workflow + step that raised this
   * prompt (v52). NULL when there is no origin to record: every pre-v52 row and
   * every prompt the main agent raises, where the thread already shows the
   * cause. Restored by /pending-prompt so a reload keeps the provenance. */
  origin_json: string | null;
  /** The trigger whose run raised this prompt (v53) — the durable half of the
   *  pairing that used to live only in a notification payload and a promise in
   *  memory. NULL for every prompt raised in a chat turn, which is nearly all of
   *  them, and for every pre-v53 row. A SOFT reference across a database
   *  boundary (`triggers` is in engine.db): no FK, no JOIN, and a dangling value
   *  reads as "no trigger is waiting on this". */
  trigger_id: string | null;
  /** Who asked (v57): the `principalTag` of the asking run. NULL is the owner's. */
  created_by: string | null;
  /** 1 when a run started by hand asked (v57). */
  hand_run: number;
  /** The grant a mandate's question was asked under (v60). NULL for the owner's questions and
   *  for a mandate's question written before v60, which `expireEndedMandates` reads as ended. */
  mandate_id: string | null;
  /** Who answered (v68): the answering request's tag, and the grant id beside a mandate's. NULL
   *  while the question is open and on every row answered before v68. */
  answered_by: string | null;
  answered_mandate_id: string | null;
  answer: string | null;
  answer_saved: number | null;
  /** Non-NULL when the secret answer was a server-side rejection rather
   * than a user cancel. See migration v29 and the `SecretOutcome` type for
   * the canonical value set. NULL for ask_user rows and for real save/
   * cancel. */
  answer_error: string | null;
  /** Why the question was closed without an answer, when that was not its own expiry (v59):
   *  `process_restarted` for a question the boot or shutdown sweep closed. NULL otherwise. */
  closed_reason: PromptClosedReason | null;
  status: PromptStatus;
  created_at: string;
  answered_at: string | null;
  expires_at: string;
}

/** A richer view of how a wait ended. Callers that only want the answer can
 * keep using `waitForAnswer`; callers that need to distinguish timeout from
 * abort from dismiss (e.g. the tool handler) use `waitForSettled`. */
export type PromptOutcome =
  | { status: 'answered'; row: PendingPromptRow }
  | { status: 'expired' }
  | { status: 'aborted' };

/**
 * The engine's own confirmation a stored question is, read from its engine-only marker
 * (`insertAskUser`'s `consent`). Parsed, not substring-matched; anything else — no marker, a
 * malformed one, a question stored before the marker existed — is no consent at all.
 */
export function consentOfPayload(payloadJson: string | null): ConsentKind | undefined {
  if (payloadJson === null) return undefined;
  try {
    const parsed: unknown = JSON.parse(payloadJson);
    if (typeof parsed !== 'object' || parsed === null) return undefined;
    const { kind, consent } = parsed as { kind?: unknown; consent?: unknown };
    return kind === 'consent' && isConsentKind(consent) ? consent : undefined;
  } catch {
    return undefined;
  }
}

/** The action a stored consent names on its button (`PromptMeta.consentAction`), if it is one. */
export function consentActionOfPayload(payloadJson: string | null): ConsentAction | undefined {
  if (consentOfPayload(payloadJson) === undefined || payloadJson === null) return undefined;
  const { action } = JSON.parse(payloadJson) as { action?: unknown };
  return isConsentAction(action) ? action : undefined;
}

/**
 * The plugin door a stored `guard-door` consent offers to treat like other writes
 * (`PromptMeta.consentDoor`), as the engine stored it with its question. Any other consent, or a
 * marker without a well-formed door, has none.
 */
export function consentDoorOfPayload(payloadJson: string | null): ConsentDoor | undefined {
  if (consentOfPayload(payloadJson) !== 'guard-door' || payloadJson === null) return undefined;
  const { door } = JSON.parse(payloadJson) as { door?: unknown };
  return isConsentDoor(door) ? { host: door.host, door: door.door, name: door.name } : undefined;
}

/**
 * The language a stored consent's text was worded in, so the page draws its buttons and its other
 * words in that language too, also after a reload or a switch of the page's language. A consent
 * stored before the field existed has none, and the page then uses its own.
 */
export function consentLanguageOfPayload(payloadJson: string | null): NoticeLanguage | undefined {
  if (consentOfPayload(payloadJson) === undefined || payloadJson === null) return undefined;
  const { lang } = JSON.parse(payloadJson) as { lang?: unknown };
  return lang === 'de' || lang === 'en' ? lang : undefined;
}

/**
 * Is this payload the engine-posed onboarding card?
 *
 * Parsed, not substring-matched. `payload_json` is caller-supplied on
 * `insertConnectMail`, so a `.includes('onboarding_basics')` would misread an
 * account id or folder name that merely contains those characters — and it must
 * agree with the `json_extract(... '$.kind')` the SQL uses, or the two halves of
 * the same rule can disagree. Malformed JSON is not an onboarding card.
 */
function isOnboardingBasicsPayload(payloadJson: string | null): boolean {
  if (payloadJson === null) return false;
  try {
    const parsed: unknown = JSON.parse(payloadJson);
    return (
      typeof parsed === 'object' && parsed !== null &&
      (parsed as { kind?: unknown }).kind === 'onboarding_basics'
    );
  } catch {
    return false;
  }
}

/**
 * The origin fields, in ONE place, welded to the type: each one's wire name and
 * whether it is text (a string to clamp) or a flag.
 *
 * `Record<keyof PromptOrigin, …>` is exhaustive, so a field added to
 * {@link PromptOrigin} and not here is a COMPILE error rather than a field that
 * persists and never reads back — which is what a second hand-written list
 * would eventually produce. Everything below derives from this, so the write
 * side, the read side and the wire cannot know different sets.
 */
const ORIGIN_FIELD_SET: Record<keyof PromptOrigin, { wire: string; text: boolean }> = {
  workflowName: { wire: 'workflow_name', text: true },
  stepId: { wire: 'step_id', text: true },
  stepTask: { wire: 'step_task', text: true },
  // Not text: a boolean the spawner sets. See PromptOrigin.subagent.
  subagent: { wire: 'subagent', text: false },
  subagentName: { wire: 'subagent_name', text: true },
  subagentTask: { wire: 'subagent_task', text: true },
};
const ORIGIN_FIELDS = Object.keys(ORIGIN_FIELD_SET) as (keyof PromptOrigin)[];
/** The text fields — everything with a length to clamp and a string to read. */
const ORIGIN_TEXT_FIELDS = ORIGIN_FIELDS.filter(
  (field): field is Exclude<keyof PromptOrigin, 'subagent'> => ORIGIN_FIELD_SET[field].text,
);

/**
 * What a single origin field may carry into a row and onto the wire.
 *
 * NOT the display bound — the client clamps a label at 80 and a task at 160,
 * and that number is free to change without touching anything here. This one
 * has a different job: `spec.task` may be 16 KB (`MAX_SPAWN_TASK_LENGTH`), and
 * without a bound at the producer every prompt row and every SSE frame carried
 * all of it to render 160 characters. Keeping the two numbers separate is
 * deliberate — unifying them would tie a storage bound to a design decision.
 */
const ORIGIN_MAX_CHARS = 512;

function boundOriginText(value: string): string {
  const points = [...value];
  return points.length > ORIGIN_MAX_CHARS ? points.slice(0, ORIGIN_MAX_CHARS).join('') : value;
}

/**
 * Narrow a `PromptMeta` to the origin fields worth persisting, or `undefined`
 * when the prompt has no origin. Takes the whole meta rather than one argument
 * per field on purpose: a call site cannot pass some of them and silently drop
 * the workflow name.
 */
export function promptOriginOf(meta: PromptMeta | undefined): PromptOrigin | undefined {
  if (!meta) return undefined;
  // Empty counts as absent, matching the client-side parser. An `undefined`-vs-
  // `''` split between the two would persist `{"workflowName":""}` here and then
  // render nothing there — the row would claim an origin the dialog denies.
  const out: PromptOrigin = {};
  let present = false;
  for (const field of ORIGIN_TEXT_FIELDS) {
    const value = meta[field];
    if (typeof value !== 'string' || value === '') continue;
    out[field] = boundOriginText(value);
    present = true;
  }
  if (meta.subagent === true) { out.subagent = true; present = true; }
  return present ? out : undefined;
}

/**
 * The origin as an SSE prompt event carries it — flat, snake_case, derived from
 * the same table so a field cannot be named on one side and forgotten here.
 *
 * Four events used to spread these fields by hand, which is four places to
 * forget one — and they read the meta RAW while the database row went through
 * `promptOriginOf`, so an empty string was absent in the row and present on the
 * wire. One derivation for both ends that.
 */
export function originWireFields(meta: PromptMeta | undefined): Record<string, string | true | undefined> {
  const origin = promptOriginOf(meta);
  const out: Record<string, string | true | undefined> = {};
  for (const field of ORIGIN_FIELDS) out[ORIGIN_FIELD_SET[field].wire] = origin?.[field];
  return out;
}

/**
 * Read back a persisted origin. Malformed JSON yields `undefined` rather than
 * throwing: the origin is a label on a prompt, and a bad label must not take
 * down the resume of the prompt a run is blocked on.
 */
export function parseOriginJson(raw: string | null): PromptOrigin | undefined {
  if (!raw) return undefined;
  try {
    // Deliberately no `typeof parsed === 'object'` / not-an-array guard: the
    // per-field string checks below already reject every non-object shape by
    // reading `undefined` off it, and `null` throws into the catch. A guard
    // whose removal changes no output is not a guard — it is an untestable
    // branch that makes the function look more careful than it is.
    const o = JSON.parse(raw) as Record<string, unknown>;
    const meta: PromptMeta = {};
    for (const field of ORIGIN_TEXT_FIELDS) {
      const value = o[field];
      if (typeof value === 'string') meta[field] = value;
    }
    if (o['subagent'] === true) meta.subagent = true;
    return promptOriginOf(meta);
  } catch {
    return undefined;
  }
}

/**
 * Who asked a question (v57, PRD customer-granted-operator-access §3.13 E2): the principal of
 * the run that raised it. The row keeps its `principalTag` (`created_by`) for the binding — a
 * mandate answers only questions its own runs asked — and, for a mandate, the grant it asked
 * under (`mandate_id`, v60) for the end: the question closes with that grant (§3.13 B4). Both
 * come from the one principal, so no writer can stamp the one without the other. A question
 * without a stamp is the owner's. `handRun` marks a question asked by a run started by hand,
 * so the worker can tell it apart after a restart (the run that knew is gone).
 */
export interface PromptStamp {
  readonly principal: RequestPrincipal;
  readonly handRun?: boolean | undefined;
}

/**
 * Who asked this question, as a principal: the owner, or the mandate with the grant it asked
 * under. For the worker, which picks up a question after the run that asked it is gone.
 */
export function principalOfPrompt(row: Pick<PendingPromptRow, 'created_by' | 'mandate_id'>): RequestPrincipal {
  if (!isMandateTag(row.created_by)) return OWNER_PRINCIPAL;
  const p = principalFromTag(row.created_by);
  return p.kind === 'mandate' && row.mandate_id !== null ? { ...p, mandateId: row.mandate_id } : p;
}

/**
 * Whether a mandate's test run by hand asked this question: the run that asked was a test of a
 * proposal the owner has not confirmed (`hand_run`, set only for such a test), and the mandate is
 * the one who started it. Only that mandate answers it.
 */
export function isHandTestQuestion(row: Pick<PendingPromptRow, 'hand_run' | 'created_by'>): boolean {
  return row.hand_run === 1 && isMandateTag(row.created_by);
}

/**
 * The address of the mandate whose test run by hand asked this question, for the line that names
 * the question's source; undefined for any other question.
 */
export function handTestOf(row: Pick<PendingPromptRow, 'hand_run' | 'created_by'>): string | undefined {
  if (!isHandTestQuestion(row)) return undefined;
  const p = principalFromTag(row.created_by);
  return p.kind === 'mandate' ? p.email : undefined;
}

/**
 * Who reads a question once it is stored. `attended`: the run's own chat shows it, with the run
 * above it (the `/run` stream, and `/pending-prompt` on reconnect). Anything else is answered
 * later without the run in view — from a notification, by someone who did not watch it.
 * `blocked`: the question asks to approve a hard block (`DangerSignal.hardBlock`).
 */
export interface QuestionAudience { blocked: boolean; attended: boolean }

/** What a question's function answers when {@link UnattendedBlockError} refused it: no person
 *  gave it, so the agent reports the refusal itself instead of a denial by the user. */
export const UNATTENDED_BLOCK_ANSWER = '__unattended_block__';

/** A hard block was to be stored for an unattended reader: it is refused, not queued. */
export class UnattendedBlockError extends Error {
  constructor() {
    super('A hard block is not queued for approval in an unattended run.');
    this.name = 'UnattendedBlockError';
  }
}

export class PromptConflictError extends Error {
  constructor(sessionId: string) {
    super(`Session ${sessionId} already has a pending prompt`);
    this.name = 'PromptConflictError';
  }
}

// ── Constants ────────────────────────────────────────────────────────────────

const PROMPT_TTL_MS = 24 * 60 * 60_000; // 24 hours
// Safety-net expiry check inside waitForAnswer — the event bus handles the
// happy path; this timer only catches prompts whose 24h TTL elapsed while the
// handler was awaiting.
const EXPIRY_CHECK_MS = 30_000;
// `expires_at` is written as an ISO string (`2026-10-10T09:00:00.000Z`). SQLite's
// `datetime('now')` is `2026-10-10 09:00:00`, and compared as TEXT the two disagree for
// the whole expiry day: `T` sorts after the space, so a prompt read as still live until
// the date rolled over — up to a day past its TTL, while `waitForSettled` (which compares
// in JS) had already given up on it. Both sides go through `julianday()`, which reads
// either form as an instant, to the millisecond on both sides.
const EXPIRED = `julianday(expires_at) <= julianday('now')`;
const NOT_EXPIRED = `julianday(expires_at) > julianday('now')`;

// ── Store ────────────────────────────────────────────────────────────────────

export class PromptStore {
  private readonly db: Database.Database;
  private readonly emitter = new EventEmitter();

  // Prepared statements (lazy-initialized)
  private _stmtInsert: Database.Statement | undefined;
  private _stmtAnswer: Database.Statement | undefined;
  private _stmtAnswerSecret: Database.Statement | undefined;
  private _stmtGetPending: Database.Statement | undefined;
  private _stmtListPending: Database.Statement | undefined;
  private _stmtGetById: Database.Statement | undefined;
  private _stmtExpireOld: Database.Statement | undefined;
  private _stmtExpireUnparked: Database.Statement | undefined;
  private _stmtSetPartial: Database.Statement | undefined;

  constructor(db: Database.Database) {
    this.db = db;
    // Each concurrent session's waitForAnswer subscribes one listener. In
    // steady state there is ≤1 waiter per session; bump the limit so we don't
    // see warnings under load.
    this.emitter.setMaxListeners(1000);
  }

  // ── Insert ──────────────────────────────────────────────────────────────

  /**
   * Store a run's question for its reader. Every production path that stores an ask_user prompt
   * goes through here, and says who reads it: a hard block for an unattended reader throws
   * {@link UnattendedBlockError} before any row exists, so nothing is queued and nobody is
   * notified. The audience is a required argument, so a new caller cannot leave it out; without
   * `attended: true` the reader counts as unattended.
   */
  insertQuestion(audience: QuestionAudience, ...args: Parameters<PromptStore['insertAskUser']>): string {
    if (audience.blocked && !audience.attended) throw new UnattendedBlockError();
    return this.insertAskUser(...args);
  }

  /** Insert a single-question ask_user prompt. Throws PromptConflictError if
   * this session already has a pending prompt. `multiSelect` persists the
   * multi-select-pills opt-in so a reconnect can restore it (v33). */
  insertAskUser(
    sessionId: string,
    question: string,
    options?: string[],
    multiSelect?: boolean,
    segments?: readonly PromptSegment[],
    origin?: PromptOrigin,
    /** Set only by the WorkerLoop, when the asking run belongs to a trigger.
     *  Every other caller leaves it undefined. */
    triggerId?: string,
    stamp?: PromptStamp,
    /** The engine's own confirmation this is (`PromptMeta.consent`); never set for a model's question. */
    consent?: ConsentKind,
    /** What that confirmation's button names (`PromptMeta.consentAction`). */
    consentAction?: ConsentAction,
    /** The language that confirmation's text is worded in; stored with the marker only. */
    consentLanguage?: NoticeLanguage,
    /** For a `guard-door` confirmation: the door its second yes stores (`PromptMeta.consentDoor`). */
    consentDoor?: ConsentDoor,
  ): string {
    return this._insert({
      sessionId,
      promptType: 'ask_user',
      triggerId,
      stamp,
      question,
      optionsJson: options ? JSON.stringify(options) : null,
      questionsJson: null,
      // Only stored when there is a distinction to preserve — an all-frame
      // prompt is exactly what NULL already means.
      segmentsJson: segments?.some((s) => s.kind === 'value') ? JSON.stringify(segments) : null,
      secretName: null,
      secretKeyType: null,
      multiSelect: multiSelect === true,
      // The engine-only consent marker, like the onboarding card's: a question the model
      // writes stores NULL here, so no option text can make it the engine's confirmation.
      payloadJson: consent !== undefined ? JSON.stringify({ kind: 'consent', consent, ...(consentAction !== undefined ? { action: consentAction } : {}), ...(consentLanguage !== undefined ? { lang: consentLanguage } : {}), ...(consent === 'guard-door' && consentDoor !== undefined ? { door: { host: consentDoor.host, door: consentDoor.door, name: consentDoor.name } } : {}) }) : null,
      origin,
    });
  }

  /** Insert a multi-question (tabs) ask_user prompt. All questions are
   * answered in a single reply. Throws PromptConflictError on collision. */
  insertAskUserTabs(sessionId: string, questions: TabQuestion[], origin?: PromptOrigin, stamp?: PromptStamp): string {
    if (questions.length === 0) throw new Error('insertAskUserTabs: questions must be non-empty');
    return this._insert({
      sessionId,
      stamp,
      promptType: 'ask_user',
      // question held separately for logging / restoration; canonical data is
      // in questions_json.
      question: questions[0]!.question,
      optionsJson: null,
      questionsJson: JSON.stringify(questions),
      secretName: null,
      secretKeyType: null,
      multiSelect: false,
      payloadJson: null,
      origin,
    });
  }

  insertAskSecret(sessionId: string, name: string, prompt: string, keyType?: string, origin?: PromptOrigin, stamp?: PromptStamp): string {
    return this._insert({
      sessionId,
      stamp,
      promptType: 'ask_secret',
      question: prompt,
      optionsJson: null,
      questionsJson: null,
      secretName: name,
      secretKeyType: keyType ?? null,
      multiSelect: false,
      payloadJson: null,
      origin,
    });
  }

  /** Insert a `connect_mail` prompt carrying the staged mail-account data
   * (JSON `MailConnectPromptData`). The consent step renders it and forwards
   * the account to POST /api/mail/accounts; the password is entered there and
   * never touches this row. Throws PromptConflictError on collision. */
  insertConnectMail(sessionId: string, question: string, payloadJson: string, origin?: PromptOrigin, stamp?: PromptStamp): string {
    return this._insert({
      sessionId,
      stamp,
      promptType: 'connect_mail',
      question,
      optionsJson: null,
      questionsJson: null,
      secretName: null,
      secretKeyType: null,
      multiSelect: false,
      payloadJson,
      origin,
    });
  }

  /** Insert the engine-posed Step-0 onboarding-basics prompt (Onboarding Wave 1,
   * D9v2). Tabs-shaped (so the existing /reply-tabs answers it), but `payload_json`
   * carries the engine-only marker `{kind:'onboarding_basics', keys}`. That marker is
   * the promote-path SECURITY DISCRIMINATOR: a model-composed ask_user/tabs prompt has
   * `payload_json` NULL, so it can never be promoted to `user_asserted` via the
   * onboarding path — only a prompt this method inserted qualifies. `keys` maps each
   * answer slot to its catalog key. Throws PromptConflictError on collision. */
  insertOnboardingBasics(sessionId: string, questions: TabQuestion[], keys: string[], stamp?: PromptStamp): string {
    if (questions.length === 0) throw new Error('insertOnboardingBasics: questions must be non-empty');
    return this._insert({
      sessionId,
      stamp,
      promptType: 'ask_user',
      question: questions[0]!.question,
      optionsJson: null,
      questionsJson: JSON.stringify(questions),
      secretName: null,
      secretKeyType: null,
      multiSelect: false,
      payloadJson: JSON.stringify({ kind: 'onboarding_basics', keys }),
    });
  }

  private _insert(args: {
    sessionId: string;
    promptType: PromptType;
    question: string;
    optionsJson: string | null;
    questionsJson: string | null;
    segmentsJson?: string | null;
    secretName: string | null;
    secretKeyType: string | null;
    multiSelect: boolean;
    payloadJson: string | null;
    origin?: PromptOrigin | undefined;
    /** Written INSIDE the insert, not by a follow-up UPDATE: between the two
     *  there would be a window in which the row exists without its pointer, and
     *  that window is exactly when a concurrent boot expiry must be able to tell
     *  a parked question apart from an ordinary one. */
    triggerId?: string | undefined;
    stamp?: PromptStamp | undefined;
  }, retry = false): string {
    const id = randomUUID();
    const expiresAt = new Date(Date.now() + PROMPT_TTL_MS).toISOString();
    try {
      this._getInsertStmt().run(
        id,
        args.sessionId,
        args.promptType,
        args.question,
        args.optionsJson,
        args.questionsJson,
        args.segmentsJson ?? null,
        args.secretName,
        args.secretKeyType,
        null, // answer
        null, // answer_saved
        'pending',
        expiresAt,
        args.multiSelect ? 1 : null,
        args.payloadJson,
        args.origin ? JSON.stringify(args.origin) : null,
        args.triggerId ?? null,
        args.stamp ? principalTag(args.stamp.principal) : null,
        args.stamp?.handRun === true ? 1 : 0,
        args.stamp?.principal.kind === 'mandate' ? args.stamp.principal.mandateId ?? null : null,
      );
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('UNIQUE') || msg.includes('unique')) {
        // An ABANDONED onboarding card must not wedge the session for 24h.
        //
        // The Step-0 basics prompt is written by the UI, not by a run, and the
        // UI settles it only on SAVE (`/reply-tabs`). Its three other exits —
        // the "Skip — just start chatting" button and both fail-open error
        // paths in OnboardingBasics — return without telling the server
        // anything, and a closed tab does not either. The row then sits
        // `pending` for the full TTL, and because the per-session UNIQUE index
        // covers exactly that, EVERY later ask_user / ask_secret on the session
        // threw. It was invisible too: the pending endpoint reports
        // `onboarding_basics` as `pending: false`, so the client showed no
        // prompt while the row blocked the thread.
        //
        // An agent prompt therefore supersedes it. This is deliberately not
        // symmetric: an onboarding card never displaces an agent prompt (the
        // recursion guard below), because the agent's question is the one a run
        // is blocked on. Expired rather than deleted, so the row is still
        // there to explain what happened.
        // Retry ONCE. The expire below is a separate statement from the insert
        // that follows it, so "I just cleared the lock" is not a guarantee that
        // the retry gets it — and if the retry can itself supersede, the depth
        // is governed by whatever else is writing, not by this function. One
        // retry is all the fix needs: the card it clears is the only thing it
        // claims to clear.
        if (!retry && !isOnboardingBasicsPayload(args.payloadJson)) {
          const superseded = this._expireAbandonedOnboardingBasics(args.sessionId);
          if (superseded) return this._insert(args, true);
        }
        throw new PromptConflictError(args.sessionId);
      }
      throw err;
    }
    return id;
  }

  /**
   * Expire a pending `onboarding_basics` row for this session, if that is what
   * is holding the per-session lock. Returns whether one was expired — so the
   * caller retries ONCE and, if something else holds the lock, still conflicts.
   */
  private _expireAbandonedOnboardingBasics(sessionId: string): boolean {
    const result = this.db
      .prepare(
        // `json_valid` first: `json_extract` THROWS on malformed JSON, and this
        // runs inside the UNIQUE-conflict catch — so a bad row would replace a
        // PromptConflictError with a raw SQLite error escaping through it. Every
        // caller stringifies today, which makes it latent rather than fine.
        // `status = 'pending'` is load-bearing, not tidiness: without it an
        // ANSWERED card gets flipped to expired, and `/promote` then refuses it
        // with "Prompt not answered yet" — the basics the user typed never reach
        // durable knowledge.
        `UPDATE pending_prompts SET status = 'expired', closed_reason = 'superseded'
          WHERE session_id = ? AND status = 'pending'
            AND json_valid(payload_json)
            AND json_extract(payload_json, '$.kind') = 'onboarding_basics'`,
      )
      .run(sessionId);
    return result.changes > 0;
  }

  // ── Answer ──────────────────────────────────────────────────────────────

  /** Answer a single-question ask_user. Idempotent: returns true only the
   * first time the prompt transitions to 'answered' (matches status='pending'
   * AND not expired). Subsequent calls return false but do not error.
   *
   * A typed answer is stored only through this method, `answerUserTabs` and
   * `setPartialAnswers`, whichever route brought it, so a credential typed as an
   * answer is masked here (`withoutTypedCredentials`, as at the run route): before
   * the row stores it and before the asking tool hands it to the model.
   *
   * `by` is the principal that answered, recorded beside the answer. Required on every way an
   * answer is stored, so a new route cannot settle a question without saying who did.
   *
   * An answer from anyone but the owner that reads as carrying a key is not stored at all
   * (`refuseMandateKey`): it throws `MandateKeyInputError`, and the question stays open. */
  answerUser(promptId: string, answer: string, by: RequestPrincipal): boolean {
    refuseMandateKey(by, [answer]);
    const result = this._getAnswerStmt().run(withoutTypedCredentials(answer), principalTag(by), mandateIdOf(by) ?? null, promptId);
    const changed = result.changes > 0;
    if (changed) this._emitSettled(promptId);
    return changed;
  }

  /** Answer a multi-question (tabs) ask_user. Answers are stored as a JSON
   * string[] in the answer column. Ordering must match questions ordering. */
  answerUserTabs(promptId: string, answers: string[], by: RequestPrincipal): boolean {
    refuseMandateKey(by, answers);
    // Shared UPDATE path: stores JSON-encoded array in the same `answer`
    // column single-question uses. Handler disambiguates by presence of
    // questions_json on the row.
    // Masked without the note: a tab answer can become knowledge the user asserted
    // (onboarding basics), and the note is the engine's text, not the user's.
    const masked = answers.map((a) => maskCredentialInput(a).text);
    const result = this._getAnswerStmt().run(JSON.stringify(masked), principalTag(by), mandateIdOf(by) ?? null, promptId);
    const changed = result.changes > 0;
    if (changed) this._emitSettled(promptId);
    return changed;
  }

  /** Optional: persist partial answers so a reconnect mid-batch can restore
   * progress. Doesn't settle the prompt — the handler keeps awaiting. Masked
   * like a final answer, without the note: the partial goes back to the form,
   * not to the model. `by` as at `answerUser`: a mandate's partial that reads as carrying a key
   * is not stored. */
  setPartialAnswers(promptId: string, partial: (string | null)[], by: RequestPrincipal): boolean {
    refuseMandateKey(by, partial);
    const masked = partial.map((a) => (a === null ? null : maskCredentialInput(a).text));
    const result = this._getSetPartialStmt().run(JSON.stringify(masked), promptId);
    return result.changes > 0;
  }

  /** Answer an ask_secret. The outcome distinguishes a real user-cancel from
   * a server-side rejection (managed write-allowlist or vault error) — see
   * the SecretOutcome contract for why. The value itself is never held by
   * the PromptStore. */
  answerSecret(promptId: string, outcome: SecretOutcome, by: RequestPrincipal): boolean {
    const savedFlag = outcome === 'saved' ? 1 : 0;
    // 'saved' and 'canceled' = real user-driven outcomes → answer_error stays NULL.
    // 'managed_blocked', 'preset_client_secret' and 'vault_error' = server-side rejection → record reason.
    const errorReason = outcome === 'saved' || outcome === 'canceled' ? null : outcome;
    const result = this._getAnswerSecretStmt().run(savedFlag, errorReason, principalTag(by), mandateIdOf(by) ?? null, promptId);
    const changed = result.changes > 0;
    if (changed) this._emitSettled(promptId);
    return changed;
  }

  /** Settle a `connect_mail` prompt. `connected` = the mail-account route
   * accepted the account; false = the user dismissed the consent step. Reuses
   * the answer_saved column as the connected flag (1 = connected, 0 =
   * canceled); answer_error stays NULL — there is no managed-block path here.
   * The password is never seen by the store. */
  answerMailConnect(promptId: string, connected: boolean, by: RequestPrincipal): boolean {
    const result = this._getAnswerSecretStmt().run(connected ? 1 : 0, null, principalTag(by), mandateIdOf(by) ?? null, promptId);
    const changed = result.changes > 0;
    if (changed) this._emitSettled(promptId);
    return changed;
  }

  // ── Query ───────────────────────────────────────────────────────────────

  /** Get the pending (non-expired) prompt for a session, if any. */
  getPending(sessionId: string): PendingPromptRow | undefined {
    return this._getGetPendingStmt().get(sessionId) as PendingPromptRow | undefined;
  }

  getById(promptId: string): PendingPromptRow | undefined {
    return this._getGetByIdStmt().get(promptId) as PendingPromptRow | undefined;
  }

  /**
   * Every pending (non-expired) question, as `getPending` reads it — at most one per session,
   * which the unique index `idx_pending_prompts_session_unique` holds. The engine-posed
   * onboarding card is left out, as `/pending-prompt` hides it. Read by `GET /api/runs/active`,
   * which marks the threads a scheduled run's question waits in.
   */
  listPendingSessions(): Array<{ id: string; session_id: string; created_at: string; hand_test_of?: string | undefined }> {
    const rows = this._getListPendingStmt().all() as Array<{ id: string; session_id: string; created_at: string; payload_json: string | null; hand_run: number; created_by: string | null }>;
    return rows
      .filter((row) => !isOnboardingBasicsPayload(row.payload_json))
      .map((row) => ({ id: row.id, session_id: row.session_id, created_at: row.created_at, hand_test_of: handTestOf(row) }));
  }

  // ── Lifecycle ───────────────────────────────────────────────────────────

  /**
   * Time-based housekeeping: expire pending prompts past `expires_at`, and
   * detach an ANSWERED prompt whose answer nobody ever came for.
   *
   * The second half is what bounds the durable pointer. Once the re-arm pass
   * makes a trigger due, the row is `answered` with `trigger_id` still set,
   * waiting for the next dispatch to read it — and `waiting_until` is already
   * gone, so the trigger side no longer bounds anything. If that dispatch never
   * happens (the trigger is disabled, its consent revoked, or it is deleted —
   * `deleteTrigger` does not touch this table, there is no FK across the two
   * databases) the pointer would otherwise live forever, and the day the trigger
   * became due again through some unrelated path, a fresh run would be handed a
   * stale question and answer as if it had just asked them.
   *
   * Bounded by the row's own `expires_at`, which is the same clock everything
   * else here uses. The row stays `answered` — it was answered — and only stops
   * being a trigger's business.
   */
  expireOld(): number {
    const rows = this.db
      .prepare(`SELECT id FROM pending_prompts WHERE status = 'pending' AND ${EXPIRED}`)
      .all() as { id: string }[];
    const result = this._getExpireOldStmt().run();
    // Detach answered-but-unclaimed pointers on the same pass and the same clock.
    this.db
      .prepare(
        `UPDATE pending_prompts SET trigger_id = NULL
         WHERE status = 'answered' AND trigger_id IS NOT NULL AND ${EXPIRED}`,
      )
      .run();
    // Emit for each so pending waiters return promptly.
    for (const row of rows) this._emitSettled(row.id);
    return result.changes;
  }

  /**
   * Expire every pending prompt EXCEPT the ones a trigger is parked on
   * (§0 A1/A2). Called at both process lifecycle boundaries — boot and
   * shutdown — and the exception has to hold at both, or the one that runs
   * first defeats the other.
   *
   * Named for what it does rather than for what it used to do. It was
   * `expireAll`, and it really did expire all: a prompt is bound to a live SSE
   * connection that a restart has already severed, so keeping one meant keeping
   * a question nobody could answer. A trigger's question is the exception,
   * because the answer does not have to arrive in the same process — the run
   * that asked is gone, and the trigger is what remembers.
   *
   * The predicate is purely local (`trigger_id IS NULL`), which is the whole
   * reason §0 put the pointer on this side: `triggers` lives in engine.db, this
   * table in history.db, and there is no ATTACH anywhere in the tree.
   *
   * What keeps a surviving prompt from living forever is its own `expires_at`.
   * While it is `pending`, `expireOld()` expires it on that clock and the
   * trigger's `waiting_until` ends the wait on the tick's. Once it is ANSWERED
   * neither of those applies — `expireOld` only expired pending rows and
   * `endWait` has already cleared the deadline — so `expireOld` detaches the
   * pointer on the same `expires_at`. Both states are bounded; an earlier
   * version of this comment claimed the first bound covered the second.
   *
   * Every row it closes carries `closed_reason = 'process_restarted'`, so an answer that
   * arrives later is told the run that asked is gone, not only that the question expired.
   * The reason is generic on purpose: the sweep cannot tell a chat question from one a
   * workflow run asked, and for both the process that would have read the answer is gone.
   */
  expireUnparked(): number {
    const rows = this.db
      .prepare(`SELECT id FROM pending_prompts WHERE status = 'pending' AND trigger_id IS NULL`)
      .all() as { id: string }[];
    const result = this._getExpireUnparkedStmt().run();
    for (const row of rows) this._emitSettled(row.id);
    return result.changes;
  }

  /**
   * Close the questions a run is waiting on in a thread the owner just deleted, with
   * `closed_reason = 'thread_deleted'`. The only place to answer them was that thread, so they
   * could no longer be answered; the run waiting on one is released now, and reads the reason,
   * instead of waiting for the TTL. Only this thread's questions, and only live waits
   * (`trigger_id IS NULL`): a parked question belongs to its trigger's wait, which ends on its
   * own deadline. `includeParked` closes a parked one too, for a delete that blanked its text:
   * nobody should answer a question they can no longer read.
   */
  withdrawForDeletedThread(sessionId: string, includeParked = false): number {
    const rows = this.db
      .prepare(`SELECT id FROM pending_prompts WHERE session_id = ? AND status = 'pending'${includeParked ? '' : ' AND trigger_id IS NULL'}`)
      .all(sessionId) as { id: string }[];
    const close = this.db.prepare(
      `UPDATE pending_prompts SET status = 'expired', closed_reason = 'thread_deleted' WHERE id = ? AND status = 'pending'`,
    );
    let closed = 0;
    for (const row of rows) {
      if (close.run(row.id).changes > 0) {
        closed += 1;
        this._emitSettled(row.id);
      }
    }
    return closed;
  }

  /**
   * Close every pending question a mandate asked whose grant has ended (PRD
   * customer-granted-operator-access §3.13 B4): expired, revoked, or not known to `isLive`.
   * A mandate's question without a grant (written before v60) counts as ended. Each row
   * closes with `closed_reason = 'mandate_ended'`, for the owner as well: the question was the
   * mandate's, and the run waiting on it is released (`waitForSettled` reads `expired`).
   *
   * `isLive` is passed in because the ends live in engine.db and this table in history.db,
   * with no join between them. Called from the engine's prompt sweep and on a revoke.
   */
  expireEndedMandates(isLive: (mandateId: string) => boolean): number {
    const rows = this.db
      .prepare(`SELECT id, created_by, mandate_id FROM pending_prompts WHERE status = 'pending'`)
      .all() as { id: string; created_by: string | null; mandate_id: string | null }[];
    const close = this.db.prepare(
      `UPDATE pending_prompts SET status = 'expired', closed_reason = 'mandate_ended' WHERE id = ? AND status = 'pending'`,
    );
    let closed = 0;
    for (const row of rows) {
      if (!isMandateTag(row.created_by)) continue;
      if (!grantHasEnded(row.mandate_id, isLive)) continue;
      if (close.run(row.id).changes > 0) {
        closed += 1;
        this._emitSettled(row.id);
      }
    }
    return closed;
  }

  /**
   * Settle every pending prompt a given trigger raised (§0 E6). Best-effort by
   * design: the caller is the expiry sweep, whose job is to END a wait, and a
   * prompt row that cannot be settled must not stop it — the alternative is a
   * trigger that waits forever because its paperwork failed.
   *
   * The ORDER matters and is why this exists as its own step. `answerUser` only
   * checks `status='pending' AND expires_at > now`, so a row left pending after
   * its trigger was ended stays answerable, and an answer arriving then would
   * revive a trigger the sweep had just finished. Settling first closes that.
   * The reverse order would leave a zombie instead of a dead prompt row.
   *
   * Returns how many rows it settled; 0 is normal (the run may have drained its
   * own row already).
   */
  expirePendingForTrigger(triggerId: string, reason: PromptClosedReason): number {
    const rows = this.db
      .prepare(`SELECT id FROM pending_prompts WHERE trigger_id = ? AND status = 'pending'`)
      .all(triggerId) as { id: string }[];
    const result = this.db
      .prepare(`UPDATE pending_prompts SET status = 'expired', closed_reason = ? WHERE trigger_id = ? AND status = 'pending'`)
      .run(reason, triggerId);
    for (const row of rows) this._emitSettled(row.id);
    return result.changes;
  }

  /**
   * The answered question a trigger is still parked on (§0 A10), if there is one.
   *
   * This single row carries everything the re-armed run needs and is the reason
   * no third column was added for it (§0 E4 forbids a speculative resume
   * column): `session_id` is the thread the question was asked in, `question`
   * and `answer` are what the new run has to be told. Answering updates a
   * database row and nothing else — `prompt-store.ts` writes to `pending_prompts`
   * and to no other table — so a thread does NOT carry the answer by itself, and
   * a run that only reused the thread id would see its own old question with no
   * reply under it.
   *
   * Newest first. A trigger should never have two answered rows attached — every
   * consumer releases the pointer as it reads — but "should never" is a claim
   * about other code, and picking an arbitrary row when it turns out false would
   * hand a run an answer to a question it did not ask.
   */
  getAnsweredForTrigger(triggerId: string): PendingPromptRow | undefined {
    return this.db
      .prepare(
        `SELECT * FROM pending_prompts WHERE trigger_id = ? AND status = 'answered'
         ORDER BY answered_at DESC LIMIT 1`,
      )
      .get(triggerId) as PendingPromptRow | undefined;
  }

  /**
   * The question a trigger is still waiting on, if there is one.
   *
   * ⛔ WHY THIS EXISTS RATHER THAN A `status === 'waiting'` TEST ON THE TRIGGER. That
   * status is a CORRELATE of "has an open question" and it is wrong in both directions.
   * Wrong-positive: if `endTriggerWait` throws — its catch is swallowed, and its own
   * sibling comment names SQLITE_BUSY and schema drift as the live causes — the trigger
   * stays `waiting` while the prompt is already `answered` and its pointer released. No
   * sweep re-arms it, so a guard built on the status locks the owner out of the one
   * recovery they had, for up to the 24-hour TTL, while telling them to answer a question
   * that is gone. Wrong-negative: the park write is also swallowed and is skipped
   * entirely when the row's deadline cannot be read back, so a pending question can point
   * at a trigger that is NOT `waiting` — which a status test cannot see at all.
   *
   * `trigger_id` plus `status = 'pending'` is the thing itself.
   */
  /**
   * The newest question a trigger's run asked, whatever became of it (v57; PRD
   * customer-granted-operator-access, register: hand-run question origin). The expiry sweep
   * and the answer re-arm read who asked and whether a run by hand did — after a restart the
   * run that knew is gone, and the trigger row may have been stamped since. Any status, on
   * purpose: the engine's own expiry (`expireOld`) may have settled the row before the sweep
   * reads it, and a reader that saw only `pending` would then fall back to the trigger row.
   */
  getLatestForTrigger(triggerId: string): PendingPromptRow | undefined {
    return this.db
      .prepare(`SELECT * FROM pending_prompts WHERE trigger_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`)
      .get(triggerId) as PendingPromptRow | undefined;
  }

  getPendingForTrigger(triggerId: string): PendingPromptRow | undefined {
    return this.db
      .prepare(
        `SELECT * FROM pending_prompts WHERE trigger_id = ? AND status = 'pending'
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(triggerId) as PendingPromptRow | undefined;
  }

  /**
   * The question each trigger is still waiting on, newest per trigger, in one read: what
   * `getPendingForTrigger` gives for one trigger, for a list that reloads every few seconds.
   * Keyed by trigger id; a trigger with no pending question has no entry.
   */
  listPendingByTrigger(): Map<string, PendingPromptRow> {
    const rows = this.db
      .prepare(
        `SELECT * FROM pending_prompts WHERE trigger_id IS NOT NULL AND status = 'pending'
         ORDER BY created_at DESC, rowid DESC`,
      )
      .all() as PendingPromptRow[];
    const byTrigger = new Map<string, PendingPromptRow>();
    for (const row of rows) {
      if (row.trigger_id !== null && !byTrigger.has(row.trigger_id)) byTrigger.set(row.trigger_id, row);
    }
    return byTrigger;
  }

  /**
   * Detach a prompt from its trigger — the answer has been handed to a run and
   * is that trigger's business no longer.
   *
   * Conditional on the pointer still being set, so it claims the answer exactly
   * once, the same shape `TriggerStore.endWait` uses for the same reason. Without
   * it the row stays `answered` with a live pointer and every later scheduled run
   * of that trigger would be handed the same stale reply. The status is left
   * `answered` because it was answered; what changes is only whose business it is.
   *
   * ⚠ And conditional on the row being SETTLED, which is the half that cannot be
   * left to the caller. The caller is a `finally`, so it runs on every exit
   * including the ones where settling the row FAILED — the abort path drains its
   * row with `expirePrompt` and swallows a throw, naming SQLITE_BUSY and schema
   * drift as reasons. A detach that fired there would orphan a question that is
   * still `pending` and still answerable: nothing would ever hand its answer to a
   * run again, which is the exact loss §0 A2 exists to prevent. Expressed here
   * rather than as a re-check at the call site, because a re-check is another
   * duty a later caller can forget and has a window this does not.
   */
  releaseTrigger(promptId: string): boolean {
    return this.db
      .prepare(
        `UPDATE pending_prompts SET trigger_id = NULL
         WHERE id = ? AND trigger_id IS NOT NULL AND status != 'pending'`,
      )
      .run(promptId).changes > 0;
  }

  /** Expire a single pending prompt by id. Used when a /run handler is
   * superseded by a fresh /run for the same session: the previous run is
   * stuck on `waitForSettled`, so the only way to drain it is to mark its
   * prompt expired and let the wait resolve. Idempotent. Returns true only
   * the first time the prompt transitions out of 'pending'. `reason` is what a late answer is told. */
  expirePrompt(promptId: string, reason: PromptClosedReason): boolean {
    const result = this.db
      .prepare(`UPDATE pending_prompts SET status = 'expired', closed_reason = ? WHERE id = ? AND status = 'pending'`)
      .run(reason, promptId);
    const changed = result.changes > 0;
    if (changed) this._emitSettled(promptId);
    return changed;
  }

  // ── Wait ────────────────────────────────────────────────────────────────

  /** Resolve when the prompt is answered, expired, or the signal aborts.
   * Returns the final row on 'answered', undefined otherwise. Event-based: a
   * 30s timer is a safety net for expiry; the happy path is sub-millisecond
   * after `answerUser` fires. */
  async waitForAnswer(promptId: string, signal?: AbortSignal): Promise<PendingPromptRow | undefined> {
    const outcome = await this.waitForSettled(promptId, signal);
    return outcome.status === 'answered' ? outcome.row : undefined;
  }

  /** Whether the database behind this store is still open. False once the engine closed it at
   *  shutdown, which is how a reader can tell a closing process from a failing query. */
  isOpen(): boolean {
    return this.db.open;
  }

  /** Like waitForAnswer but distinguishes why the wait ended. */
  waitForSettled(promptId: string, signal?: AbortSignal): Promise<PromptOutcome> {
    return new Promise<PromptOutcome>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setInterval> | undefined;
      const eventName = `settled:${promptId}`;

      /** The wait ends: no listener, no abort listener, no timer stays behind. */
      const stop = (): boolean => {
        if (settled) return false;
        settled = true;
        this.emitter.off(eventName, onSettled);
        signal?.removeEventListener('abort', onAbort);
        if (timer) clearInterval(timer);
        return true;
      };
      const settle = (outcome: PromptOutcome): void => {
        if (stop()) resolve(outcome);
      };

      const evaluate = (): void => {
        const row = this.getById(promptId);
        if (!row) return settle({ status: 'expired' });
        if (row.status === 'answered') return settle({ status: 'answered', row });
        if (row.status === 'expired') return settle({ status: 'expired' });
        if (new Date(row.expires_at).getTime() <= Date.now()) {
          this._getExpireOldStmt().run();
          // This wait ends before it tells the others, so it does not hear its own notice: a read
          // on that notice could only fail and refuse the wait that closed the row.
          settle({ status: 'expired' });
          this._emitSettled(promptId);
          return;
        }
      };

      // A read that fails ends THIS wait as refused, and like any end it leaves nothing behind.
      // Every read goes through here, the first, the timer's and the one on another wait's notice:
      // a wait that expires the row notifies the others synchronously, and a failure in one of
      // their reads would otherwise land in the notifier's catch, refuse the notifier and leave
      // the failing wait reading on.
      const read = (): void => {
        try {
          evaluate();
        } catch (err) {
          if (stop()) reject(err);
        }
      };

      const onSettled = (): void => read();
      const onAbort = (): void => settle({ status: 'aborted' });

      // Subscribe BEFORE the initial check so we never miss an answer that
      // arrives between evaluate() and the subscription.
      this.emitter.on(eventName, onSettled);
      if (signal) {
        if (signal.aborted) return settle({ status: 'aborted' });
        signal.addEventListener('abort', onAbort, { once: true });
      }
      // run-group-starter: the timer reads and expires prompt rows, never spends, and stops with the wait
      timer = setInterval(read, EXPIRY_CHECK_MS);

      // Fast path: prompt already settled.
      read();
    });
  }

  // ── Internals ───────────────────────────────────────────────────────────

  private _emitSettled(promptId: string): void {
    this.emitter.emit(`settled:${promptId}`);
  }

  private _getInsertStmt(): Database.Statement {
    return (this._stmtInsert ??= this.db.prepare(`
      INSERT INTO pending_prompts
        (id, session_id, prompt_type, question, options_json, questions_json, segments_json,
         secret_name, secret_key_type, answer, answer_saved, status, expires_at, multi_select,
         payload_json, origin_json, trigger_id, created_by, hand_run, mandate_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `));
  }

  private _getAnswerStmt(): Database.Statement {
    return (this._stmtAnswer ??= this.db.prepare(`
      UPDATE pending_prompts
      SET answer = ?, answered_by = ?, answered_mandate_id = ?, status = 'answered', answered_at = datetime('now')
      WHERE id = ? AND status = 'pending' AND ${NOT_EXPIRED}
    `));
  }

  private _getAnswerSecretStmt(): Database.Statement {
    return (this._stmtAnswerSecret ??= this.db.prepare(`
      UPDATE pending_prompts
      SET answer_saved = ?, answer_error = ?, answered_by = ?, answered_mandate_id = ?, status = 'answered', answered_at = datetime('now')
      WHERE id = ? AND status = 'pending' AND ${NOT_EXPIRED}
    `));
  }

  private _getSetPartialStmt(): Database.Statement {
    return (this._stmtSetPartial ??= this.db.prepare(`
      UPDATE pending_prompts
      SET partial_answers_json = ?
      WHERE id = ? AND status = 'pending'
    `));
  }

  private _getGetPendingStmt(): Database.Statement {
    return (this._stmtGetPending ??= this.db.prepare(`
      SELECT * FROM pending_prompts
      WHERE session_id = ? AND status = 'pending' AND ${NOT_EXPIRED}
      ORDER BY created_at DESC LIMIT 1
    `));
  }

  private _getListPendingStmt(): Database.Statement {
    return (this._stmtListPending ??= this.db.prepare(`
      SELECT id, session_id, created_at, payload_json, hand_run, created_by FROM pending_prompts
      WHERE status = 'pending' AND ${NOT_EXPIRED}
      ORDER BY created_at DESC
    `));
  }

  private _getGetByIdStmt(): Database.Statement {
    return (this._stmtGetById ??= this.db.prepare(`
      SELECT * FROM pending_prompts WHERE id = ?
    `));
  }

  private _getExpireOldStmt(): Database.Statement {
    return (this._stmtExpireOld ??= this.db.prepare(`
      UPDATE pending_prompts
      SET status = 'expired', closed_reason = 'timed_out'
      WHERE status = 'pending' AND ${EXPIRED}
    `));
  }

  private _getExpireUnparkedStmt(): Database.Statement {
    return (this._stmtExpireUnparked ??= this.db.prepare(`
      UPDATE pending_prompts
      SET status = 'expired',
          -- A question whose own TTL already ran out (during downtime, or in the minutes before
          -- the TTL sweep's next tick) expired; the restart is not why it is closed.
          closed_reason = CASE WHEN ${NOT_EXPIRED} THEN 'process_restarted' ELSE 'timed_out' END
      WHERE status = 'pending' AND trigger_id IS NULL
    `));
  }
}
