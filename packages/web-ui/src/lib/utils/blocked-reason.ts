// Why a trigger's run does not do its work (`blocked_reason` from `GET /api/triggers`): a cause the
// engine names, said here in the UI's language with the way out, and with the value it carries
// (a host) apart from the sentence so the view can set it apart. Watch kinds come from U-392; another
// cause adds a kind and a key. A failed watch run's stored cause (`watch_fetch`) is said with the
// engine's own sentence for it, without the lead that names the page; a run that never started
// (`not_run`) with the sentence of its notice, without the notice's title.

/** Why a watch could not read its page, as the engine stored it with the failed run (`RunCause`). */
export type WatchFetchCause =
  | { readonly kind: 'blocked' | 'refused' | 'unresolved' | 'unreachable' | 'tls' | 'other' }
  | { readonly kind: 'timeout'; readonly seconds: number }
  | { readonly kind: 'http'; readonly status: number }
  | { readonly kind: 'too-large'; readonly megabytes: number };

/**
 * Why a trigger's run never started, as the engine stored it with the run (`StoredNotRunCause`):
 * amounts in dollars and moments in milliseconds, so the sentence is the notice's and the moment
 * a cap's period starts anew is said in the reader's zone; once it has passed, the cause is said
 * in the past.
 */
export type NotRunCause =
  | { readonly kind: 'cap'; readonly cap: 'unknown' }
  | { readonly kind: 'cap'; readonly cap: 'daily' | 'monthly'; readonly limitUSD: number; readonly spentUSD: number; readonly own: boolean; readonly resetAtMs: number }
  | { readonly kind: 'too_small'; readonly cap: 'daily' | 'monthly'; readonly limitUSD: number; readonly spentUSD: number; readonly needUSD: number; readonly atLeast: boolean; readonly own: boolean; readonly resetAtMs: number }
  | { readonly kind: 'waiting'; readonly sinceMs: number }
  | { readonly kind: 'hook' }
  | { readonly kind: 'hold' }
  | { readonly kind: 'content'; readonly watch: boolean }
  // `way`: where the owner changes the limit per run, as the engine kept it; absent in an older row.
  | { readonly kind: 'run_limit'; readonly limitUSD: number; readonly needUSD: number; readonly way?: RunLimitWay };

/** Where the owner changes the limit per run: the settings field, support, or nowhere to say (`capWay`). */
export type RunLimitWay = 'settings' | 'support' | 'none';

/**
 * A workflow run a spending limit stopped after some of its steps, as the engine stored it with the
 * run (`LimitStopRunCause`): which limit, its amount, what the run cost, the steps done and the
 * workflow's steps; the daily and monthly budget with the moment their period starts anew.
 */
export interface LimitStopCause {
  readonly kind: 'limit_stop';
  readonly limit: 'run' | 'daily' | 'monthly';
  readonly capUSD: number;
  readonly spentUSD: number;
  readonly stepsDone: number;
  readonly stepsTotal: number;
  readonly own: boolean;
  readonly selfHosted: boolean;
  readonly resetAtMs?: number;
  /** The limit per run only; absent in an older row. */
  readonly way?: RunLimitWay;
}

/** What became of a one-shot that never started inside its run: due again at a moment, or ended. */
export type NotRunNext =
  | { readonly kind: 'retry'; readonly atMs: number }
  | { readonly kind: 'ends'; readonly why: 'answer' | 'content' };

export type BlockedReason =
  | { kind: 'watch_allow_list'; host: string } | { kind: 'watch_deny_all' } | { kind: 'watch_https' } | { kind: 'watch_fetch'; cause: WatchFetchCause }
  // `next` only for a one-shot, and not from an engine or a row before it existed.
  | { kind: 'not_run'; cause: NotRunCause; managed: boolean; selfHosted: boolean; next?: NotRunNext }
  // The hosts of the pages a scheduled workflow was refused; `more`: how many it does not name. Anyone
  // but the owner gets it without hosts, `more` and `asks`.
  | { kind: 'read_refused'; hosts?: readonly string[]; more?: number; only?: true; asks?: true }
  | LimitStopCause
  // The tables in which a run held an overwrite of existing rows, as no one could be asked, and how
  // many existing rows it would have overwritten; `more`: how many tables it does not name.
  | { kind: 'overwrite_held'; tables: readonly string[]; more?: number; rows: number; only?: true; asks?: true; limitStopped?: true };

type PolicyKind = 'watch_allow_list' | 'watch_deny_all' | 'watch_https';

export type BlockedReasonKey =
  | 'triggers.blocked_reason.watch_allow_list' | 'triggers.blocked_reason.watch_deny_all' | 'triggers.blocked_reason.watch_https'
  | 'triggers.run_cause.read_refused' | 'triggers.run_cause.read_refused_only' | 'triggers.run_cause.read_refused_more'
  | 'triggers.run_cause.read_refused_member' | 'triggers.run_cause.read_refused_only_member'
  | 'triggers.run_cause.overwrite_held_one' | 'triggers.run_cause.overwrite_held_many' | 'triggers.run_cause.overwrite_held_only_one'
  | 'triggers.run_cause.overwrite_held_only_many' | 'triggers.run_cause.overwrite_held_more' | 'triggers.run_cause.overwrite_rows'
  | 'triggers.run_cause.overwrite_row'
  | 'triggers.run_cause.watch.blocked' | 'triggers.run_cause.watch.refused' | 'triggers.run_cause.watch.unresolved'
  | 'triggers.run_cause.watch.unreachable' | 'triggers.run_cause.watch.tls' | 'triggers.run_cause.watch.other'
  | 'triggers.run_cause.watch.timeout' | 'triggers.run_cause.watch.http' | 'triggers.run_cause.watch.http_word'
  | 'triggers.run_cause.watch.too_large'
  | 'triggers.run_cause.watch.final' | 'triggers.run_cause.watch.again' | 'triggers.run_cause.watch.redirect'
  | 'triggers.run_cause.http_word.401' | 'triggers.run_cause.http_word.403' | 'triggers.run_cause.http_word.404'
  | 'triggers.run_cause.http_word.410' | 'triggers.run_cause.http_word.429' | 'triggers.run_cause.http_word.redirect'
  | 'triggers.run_cause.http_word.server'
  | 'triggers.not_run.cap_daily' | 'triggers.not_run.cap_monthly' | 'triggers.not_run.own_daily' | 'triggers.not_run.own_monthly'
  | 'triggers.not_run.small_daily' | 'triggers.not_run.small_monthly' | 'triggers.not_run.at_least' | 'triggers.not_run.up_to'
  | 'triggers.not_run.starts_daily' | 'triggers.not_run.starts_monthly'
  | 'triggers.not_run.lead_today' | 'triggers.not_run.lead_tomorrow' | 'triggers.not_run.lead_on'
  | 'triggers.not_run.since_today' | 'triggers.not_run.since_tomorrow' | 'triggers.not_run.since_on'
  | 'triggers.not_run.was_cap_daily' | 'triggers.not_run.was_cap_monthly' | 'triggers.not_run.was_own_daily' | 'triggers.not_run.was_own_monthly'
  | 'triggers.not_run.was_small_daily' | 'triggers.not_run.was_small_monthly' | 'triggers.not_run.since_daily' | 'triggers.not_run.since_monthly'
  | 'triggers.not_run.unverifiable' | 'triggers.not_run.hold' | 'triggers.not_run.next_self' | 'triggers.not_run.own_next'
  | 'triggers.not_run.restart' | 'triggers.not_run.support' | 'triggers.not_run.hook' | 'triggers.not_run.log'
  | 'triggers.not_run.waiting' | 'triggers.not_run.waiting_next'
  | 'triggers.not_run.content' | 'triggers.not_run.content_task' | 'triggers.not_run.content_watch'
  | 'triggers.not_run.retry_at' | 'triggers.not_run.from_today' | 'triggers.not_run.from_tomorrow' | 'triggers.not_run.from_on'
  | 'triggers.not_run.ends_answer' | 'triggers.not_run.ends_content'
  | 'triggers.not_run.run_limit' | 'triggers.amount_below_cent'
  | 'triggers.limit_stop.lead_run' | 'triggers.limit_stop.lead_daily' | 'triggers.limit_stop.lead_monthly'
  | 'triggers.limit_stop.kept' | 'triggers.limit_stop.run_next' | 'triggers.limit_stop.run_support';

const KEYS: Readonly<Record<PolicyKind, BlockedReasonKey>> = {
  watch_allow_list: 'triggers.blocked_reason.watch_allow_list',
  watch_deny_all: 'triggers.blocked_reason.watch_deny_all',
  watch_https: 'triggers.blocked_reason.watch_https',
};

const REDIRECTS: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

/** The word for the HTTP statuses an owner meets most, or none (the engine's `httpStatusWord`). */
function httpWordKey(status: number): BlockedReasonKey | null {
  switch (status) {
    case 401: return 'triggers.run_cause.http_word.401';
    case 403: return 'triggers.run_cause.http_word.403';
    case 404: return 'triggers.run_cause.http_word.404';
    case 410: return 'triggers.run_cause.http_word.410';
    case 429: return 'triggers.run_cause.http_word.429';
    default:
      if (REDIRECTS.has(status)) return 'triggers.run_cause.http_word.redirect';
      return status >= 500 && status <= 599 ? 'triggers.run_cause.http_word.server' : null;
  }
}

/** `text` with each `{name}` slot replaced by its value; the values are numbers and fixed words. */
function fill(text: string, vars: Readonly<Record<string, string>>): string {
  let out = text;
  for (const [name, value] of Object.entries(vars)) out = out.split(`{${name}}`).join(value);
  return out;
}

/**
 * Why a watch could not read its page, then what happens next: the engine's sentence for the cause
 * (`watchFetchFailed`) without the lead that names the page, which the card shows on its own line.
 */
export function watchFetchReason(cause: WatchFetchCause, t: (key: BlockedReasonKey) => string): string {
  const reason = ((): string => {
    switch (cause.kind) {
      case 'blocked': return t('triggers.run_cause.watch.blocked');
      case 'refused': return t('triggers.run_cause.watch.refused');
      case 'unresolved': return t('triggers.run_cause.watch.unresolved');
      case 'unreachable': return t('triggers.run_cause.watch.unreachable');
      case 'tls': return t('triggers.run_cause.watch.tls');
      case 'other': return t('triggers.run_cause.watch.other');
      case 'timeout': return fill(t('triggers.run_cause.watch.timeout'), { seconds: String(cause.seconds) });
      case 'too-large': return fill(t('triggers.run_cause.watch.too_large'), { megabytes: String(cause.megabytes) });
      case 'http': {
        const word = httpWordKey(cause.status);
        return word === null
          ? fill(t('triggers.run_cause.watch.http'), { status: String(cause.status) })
          : fill(t('triggers.run_cause.watch.http_word'), { status: String(cause.status), word: t(word) });
      }
      default: return '';
    }
  })();
  if (reason === '') return '';
  if (cause.kind === 'http' && REDIRECTS.has(cause.status)) return `${reason} ${t('triggers.run_cause.watch.redirect')}`;
  const permanent = cause.kind === 'blocked' || cause.kind === 'refused' || cause.kind === 'too-large'
    || (cause.kind === 'http' && (cause.status === 404 || cause.status === 410));
  return `${reason} ${t(permanent ? 'triggers.run_cause.watch.final' : 'triggers.run_cause.watch.again')}`;
}

/** A moment as the engine's notice says it (`resetAt`): today, tomorrow or on a date, at a time with its zone. */
function momentParts(at: Date, now: Date, lang: 'de' | 'en', timeZone: string | undefined): { day: 'today' | 'tomorrow' | 'on'; date: string; time: string } {
  const zone = timeZone === undefined ? {} : { timeZone };
  const time = at.toLocaleTimeString(lang === 'de' ? 'de-DE' : 'en-US', { hour: '2-digit', minute: '2-digit', timeZoneName: 'short', ...zone });
  const dayOf = (d: Date): string => d.toLocaleDateString('en-CA', zone);
  const today = dayOf(now);
  // The next calendar day from today's date in that zone, not now + 24 h: a day of a clock change
  // is 23 or 25 hours long.
  const [y, m, d] = today.split('-').map(Number) as [number, number, number];
  const tomorrow = new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
  const date = at.toLocaleDateString(lang === 'de' ? 'de-DE' : 'en-US', { day: 'numeric', month: 'long', ...zone });
  return { day: dayOf(at) === today ? 'today' : dayOf(at) === tomorrow ? 'tomorrow' : 'on', date, time };
}

const isAmount = (v: unknown): boolean => typeof v === 'number' && Number.isFinite(v);
const isCap = (v: unknown): boolean => v === 'daily' || v === 'monthly';

/** Whether a cause of a known kind carries the fields its sentence needs. */
function wellFormed(cause: NotRunCause): boolean {
  switch (cause.kind) {
    case 'cap': return cause.cap === 'unknown' || (isCap(cause.cap) && isAmount(cause.limitUSD) && isAmount(cause.spentUSD) && isAmount(cause.resetAtMs));
    case 'too_small': return isCap(cause.cap) && isAmount(cause.limitUSD) && isAmount(cause.spentUSD) && isAmount(cause.needUSD) && isAmount(cause.resetAtMs);
    case 'waiting': return isAmount(cause.sinceMs);
    case 'run_limit': return isAmount(cause.limitUSD) && isAmount(cause.needUSD);
    default: return true;
  }
}

/** An amount as the engine's notice says it (`usd`): two decimals, or that it is below a cent. */
function usd(amount: number, t: (key: BlockedReasonKey) => string): string {
  return amount > 0 && amount < 0.01 ? t('triggers.amount_below_cent') : `$${amount.toFixed(2)}`;
}

/** Where the moment is said: at the sentence's start, or after "since" (English takes no "on" there). */
function moment(at: Date, now: Date, lang: 'de' | 'en', timeZone: string | undefined, t: (key: BlockedReasonKey) => string, place: 'lead' | 'since' | 'from'): string {
  const p = momentParts(at, now, lang, timeZone);
  return fill(t(`triggers.not_run.${place}_${p.day}`), { date: p.date, time: p.time });
}

/** When the reader reads the card, and in which language and zone the moment is said. */
export interface ReasonClock {
  readonly now: Date;
  readonly lang: 'de' | 'en';
  /** For tests; the view passes none and gets the reader's zone. */
  readonly timeZone?: string | undefined;
}

/**
 * Why a trigger's run never started, then the way out: the engine's sentence for the cause
 * (`notRunReason`), without the notice's title. The moment a cap's period starts anew is said in
 * the reader's zone. Once that moment has passed — compared as an instant, never by the reader's
 * calendar day, whose midnight is not the cap's — the cause is said in the past, with no way out
 * and no word on whether the run starts again.
 */
export function notRunReason(reason: { readonly cause: NotRunCause; readonly managed: boolean; readonly selfHosted: boolean }, t: (key: BlockedReasonKey) => string, clock: ReasonClock): string {
  const { cause, managed, selfHosted } = reason;
  // The engine sends only causes its closed parser read back; a field missing here says nothing
  // rather than a key, "NaN" or a throw while the list renders.
  if (!wellFormed(cause)) return '';
  const step = selfHosted ? ` ${t('triggers.not_run.next_self')}` : '';
  const ifStays = selfHosted ? t('triggers.not_run.restart') : t('triggers.not_run.support');
  // An own cap changes on the limits page, on every tier, a managed plan included; the parity test
  // in not-run-reason.svelte.test.ts holds this sentence to the engine's notice.
  const ownStep = ` ${t('triggers.not_run.own_next')}`;
  const passed = (resetAtMs: number): boolean => resetAtMs <= clock.now.getTime();
  const starts = (cap: 'daily' | 'monthly', resetAtMs: number): string =>
    ` ${fill(t(`triggers.not_run.starts_${cap}`), { at: moment(new Date(resetAtMs), clock.now, clock.lang, clock.timeZone, t, 'lead') })}`;
  switch (cause.kind) {
    case 'hook': return managed ? `${t('triggers.not_run.hook')} ${t('triggers.not_run.support')}` : `${t('triggers.not_run.hook')} ${t('triggers.not_run.log')}`;
    case 'hold': return t('triggers.not_run.hold');
    case 'run_limit': {
      const lead = fill(t('triggers.not_run.run_limit'), { limit: usd(cause.limitUSD, t), need: usd(cause.needUSD, t) });
      const way = runLimitWay(cause.way, t);
      return way === '' ? lead : `${lead} ${way}`;
    }
    case 'content': return `${t('triggers.not_run.content')} ${t(cause.watch ? 'triggers.not_run.content_watch' : 'triggers.not_run.content_task')}${selfHosted ? ` ${t('triggers.not_run.log')}` : ''}`;
    case 'waiting':
      return `${fill(t('triggers.not_run.waiting'), { since: moment(new Date(cause.sinceMs), clock.now, clock.lang, clock.timeZone, t, 'since') })} ${t('triggers.not_run.waiting_next')}`;
    case 'too_small': {
      const vars = { limit: usd(cause.limitUSD, t), left: usd(Math.max(0, cause.limitUSD - cause.spentUSD), t), need: `${t(cause.atLeast ? 'triggers.not_run.at_least' : 'triggers.not_run.up_to')} ${usd(cause.needUSD, t)}` };
      if (passed(cause.resetAtMs)) return `${fill(t(`triggers.not_run.was_small_${cause.cap}`), vars)} ${t(`triggers.not_run.since_${cause.cap}`)}`;
      return `${fill(t(`triggers.not_run.small_${cause.cap}`), vars)}${starts(cause.cap, cause.resetAtMs)}${cause.own ? ownStep : step}`;
    }
    case 'cap': {
      if (cause.cap === 'unknown') return `${t('triggers.not_run.unverifiable')} ${ifStays}`;
      const vars = { limit: usd(cause.limitUSD, t), spent: usd(cause.spentUSD, t) };
      const which = cause.own ? 'own' : 'cap';
      if (passed(cause.resetAtMs)) return `${fill(t(`triggers.not_run.was_${which}_${cause.cap}`), vars)} ${t(`triggers.not_run.since_${cause.cap}`)}`;
      return `${fill(t(`triggers.not_run.${which}_${cause.cap}`), vars)}${starts(cause.cap, cause.resetAtMs)}${cause.own ? ownStep : step}`;
    }
    default: return '';
  }
}

const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;

/**
 * A workflow run a spending limit stopped, as the engine's card says it (`limitStopCard`): after
 * which step of how many, at which limit, what it cost, what is kept, the way out. The moment a
 * budget's period starts anew is said in the reader's zone and left out once it has passed.
 */
export function limitStopReason(stop: LimitStopCause, t: (key: BlockedReasonKey) => string, clock: ReasonClock): string {
  if (!isAmount(stop.capUSD) || !isAmount(stop.spentUSD) || !isCount(stop.stepsDone) || !isCount(stop.stepsTotal)) return '';
  if (stop.limit !== 'run' && stop.limit !== 'daily' && stop.limit !== 'monthly') return '';
  const steps = { n: String(stop.stepsDone), total: String(stop.stepsTotal) };
  const lead = fill(t(`triggers.limit_stop.lead_${stop.limit}`), { ...steps, cap: usd(stop.capUSD, t) });
  const kept = fill(t('triggers.limit_stop.kept'), { n: steps.n, spent: usd(stop.spentUSD, t) });
  return [lead, kept, limitStopWayOut(stop, t, clock)].filter((part) => part !== '').join(' ');
}

/**
 * Where the owner changes the limit per run, as the engine's notice says it (`runLimitWay`): the
 * field, support, or nothing; a row from before the way was kept names the field, as it did.
 */
function runLimitWay(way: unknown, t: (key: BlockedReasonKey) => string): string {
  if (way === 'support') return t('triggers.limit_stop.run_support');
  if (way === 'none') return '';
  return t('triggers.limit_stop.run_next');
}

/** The way out of such a run: where the limit per run changes, or when the budget starts anew and where to change it. */
function limitStopWayOut(stop: LimitStopCause, t: (key: BlockedReasonKey) => string, clock: ReasonClock): string {
  if (stop.limit === 'run') return runLimitWay(stop.way, t);
  const cap = stop.limit;
  const starts = isAmount(stop.resetAtMs) && stop.resetAtMs! > clock.now.getTime()
    ? fill(t(`triggers.not_run.starts_${cap}`), { at: moment(new Date(stop.resetAtMs!), clock.now, clock.lang, clock.timeZone, t, 'lead') }) : '';
  const step = stop.own ? t('triggers.not_run.own_next') : stop.selfHosted ? t('triggers.not_run.next_self') : '';
  return [starts, step].filter((part) => part !== '').join(' ');
}

/**
 * The reason as the card says it: a one-shot's new try only while the card shows that very moment
 * as the trigger's next run (`nextRunAtMs`, null when it shows none). Switched off, stopped, paused
 * or moved since, no try is promised beside a next run that says otherwise.
 */
export function withShownRetry(reason: BlockedReason, nextRunAtMs: number | null): BlockedReason {
  if (reason.kind !== 'not_run' || reason.next?.kind !== 'retry' || reason.next.atMs === nextRunAtMs) return reason;
  const { next: _next, ...rest } = reason;
  return rest;
}

/**
 * The sentence after the reason of a one-shot that never started inside its run, as the engine's
 * notice says it (`notRunNextSentence`): when it is due again, or why it ended. Nothing for a step
 * this view does not know, and nothing for a new try whose moment has passed: that try has started.
 */
export function notRunNext(next: NotRunNext | undefined, t: (key: BlockedReasonKey) => string, clock: ReasonClock): string {
  if (next === undefined || typeof next !== 'object' || next === null) return '';
  if (next.kind === 'retry') {
    if (typeof next.atMs !== 'number' || !Number.isFinite(next.atMs) || next.atMs <= clock.now.getTime()) return '';
    return fill(t('triggers.not_run.retry_at'), { at: moment(new Date(next.atMs), clock.now, clock.lang, clock.timeZone, t, 'from') });
  }
  if (next.kind === 'ends') return next.why === 'answer' ? t('triggers.not_run.ends_answer') : next.why === 'content' ? t('triggers.not_run.ends_content') : '';
  return '';
}

/**
 * Whether the reason holds the next run: the network policy refuses the watch now, so a run would
 * read nothing. A cause the last run stored does not; the next run may read the page, or start.
 */
export function holdsNextRun(reason: BlockedReason | undefined): boolean {
  return reason !== undefined && reason.kind !== 'watch_fetch' && reason.kind !== 'not_run' && reason.kind !== 'read_refused' && reason.kind !== 'overwrite_held' && reason.kind !== 'limit_stop';
}

/** The sentence around the values; `hosts` is empty where the sentence names none, all empty for a kind this view does not know. */
export function blockedReasonParts(reason: BlockedReason, t: (key: BlockedReasonKey) => string, clock: ReasonClock): { before: string; hosts: readonly string[]; after: string } {
  if (reason.kind === 'watch_fetch') return { before: watchFetchReason(reason.cause, t), hosts: [], after: '' };
  if (reason.kind === 'not_run') {
    const before = notRunReason(reason, t, clock);
    const next = before === '' ? '' : notRunNext(reason.next, t, clock);
    return { before: next === '' ? before : `${before} ${next}`, hosts: [], after: '' };
  }
  if (reason.kind === 'limit_stop') return { before: limitStopReason(reason, t, clock), hosts: [], after: '' };
  if (reason.kind === 'read_refused') {
    // Without hosts the reader is not the owner: the line says a page needed a yes and who sees which
    // hosts, never an empty list.
    if (reason.hosts === undefined) return { before: t(reason.only === true ? 'triggers.run_cause.read_refused_only_member' : 'triggers.run_cause.read_refused_member'), hosts: [], after: '' };
    // Where the status already says the page was not read (`only`), the line does not say it again (U-845).
    const [before = '', after = ''] = t(reason.only === true ? 'triggers.run_cause.read_refused_only' : 'triggers.run_cause.read_refused').split('{hosts}');
    return { before, hosts: reason.hosts, after: `${reason.more === undefined ? '' : ` ${t('triggers.run_cause.read_refused_more').replace('{n}', String(reason.more))}`}${after}` };
  }
  if (reason.kind === 'overwrite_held') {
    // Without a table to name the sentence would name none before "and 1 more"; the engine does not
    // store such a cause (`parseOverwriteHeldReason`), and the line says nothing of one.
    if (reason.tables.length === 0) return { before: '', hosts: [], after: '' };
    // As for a refused read, where the status already says the rows were not written (`only`), the
    // line does not say it again. Several tables, named or counted, take the plural sentence.
    const many = reason.tables.length + (reason.more ?? 0) > 1;
    const key = reason.only === true
      ? (many ? 'triggers.run_cause.overwrite_held_only_many' : 'triggers.run_cause.overwrite_held_only_one')
      : (many ? 'triggers.run_cause.overwrite_held_many' : 'triggers.run_cause.overwrite_held_one');
    const rows = reason.rows === 1 ? t('triggers.run_cause.overwrite_row') : fill(t('triggers.run_cause.overwrite_rows'), { n: String(reason.rows) });
    const [before = '', after = ''] = fill(t(key), { rows }).split('{tables}');
    return { before, hosts: reason.tables, after: `${reason.more === undefined ? '' : ` ${fill(t('triggers.run_cause.overwrite_held_more'), { n: String(reason.more) })}`}${after}` };
  }
  // A kind this view does not know says nothing, rather than a key or "undefined".
  if (!Object.hasOwn(KEYS, reason.kind)) return { before: '', hosts: [], after: '' };
  const text = t(KEYS[reason.kind]);
  if (reason.kind !== 'watch_allow_list') return { before: text, hosts: [], after: '' };
  const at = text.indexOf('{host}');
  if (at < 0) return { before: text, hosts: [], after: '' };
  return { before: text.slice(0, at), hosts: [reason.host], after: text.slice(at + '{host}'.length) };
}

/**
 * A host as the pieces a line may break between: after each run of dots. Each piece is shown as one
 * block, so a label that fits on a line is not split (at a hyphen, say); only a label longer than
 * the line breaks inside. Every dot is kept: the pieces join to the host exactly, since the
 * allow-list compares it exactly (`shop.example.` is not `shop.example`, `a..b` is not `a.b`).
 */
export function hostLabels(host: string): string[] {
  return host.match(/[^.]*\.+|[^.]+/g) ?? [];
}
