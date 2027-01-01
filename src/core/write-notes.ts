/**
 * The lines a headless run's refused or possibly-landed writes carry, in one place. Both
 * refusal sites write them — the agent loop's danger check and `http_request`'s consent
 * gate — and the saved-workflow run report collects them for the owner
 * (`collectWriteNotes`), because a refused write leaves its step `completed` and nothing
 * else would surface it.
 */

import type { CapabilityContract } from '../types/capability-contract.js';
import { contractGrants, isReviewedHeaderName } from '../tools/permission-guard.js';
import { followsReviewedRules } from '../tools/contract-proof.js';
import { bodyOverrideUnread, effectiveWriteMethod, isOutboundEffectFieldWrite, isOutboundEffectWrite, isReadMethod, writeMethodsNamed, writeMethodsShown } from './outbound-write.js';
import { maskSecretPatterns } from './secret-store.js';
import { currentCallMask } from './call-connection.js';
import { repairStrayCloseTag } from '../tools/builtin/model-json-body.js';
import { presetReadPost, searchPostHeaders } from './preset-read-post.js';

/** Start of the line that names a write an unattended run was not granted. */
export const UNGRANTED_WRITE_PREFIX = 'Not granted for an unattended run:';
/** Start of the message for a write that was sent and then redirected off its grant. */
export const WRITE_POSSIBLY_LANDED_PREFIX = 'Write possibly landed:';

/**
 * Scheme, host (with port) and path — never the query, which may carry values. Inside a call,
 * the host or the path is left out where it holds a stored value in any form the parser gives it
 * (`urlWithHidden`): the URL a note names may carry values filled in, and the mask the result
 * passes later finds a value only in its stored form.
 */
export function urlForNote(raw: string): string {
  const mask = currentCallMask();
  if (mask !== undefined) return mask(urlWithHidden(raw, false, mask));
  try {
    const u = new URL(raw);
    return `${u.protocol}//${u.host}${u.pathname}`;
  } catch {
    return '(unparsable URL)';
  }
}

/**
 * A write as a refusal names it, so the next attempt or grant covers each write a server may
 * run (`writeMethodsNamed`):
 *  - no other write named: the method it is gated as;
 *  - a write sent with an override naming others: the sent one first (`POST (also naming PATCH)`);
 *  - a read sent with an override naming writes: the writes first, since a grant never needs the
 *    read (`DELETE (sent as GET)`).
 */
export function writeForNote(sentMethod: string, gatedMethod: string, named: readonly string[], unread = false): string {
  if (unread) return `${writeForNote(sentMethod, sentMethod, named)}${UNREAD_OVERRIDE_NOTE}`;
  const alsoNamed = named.filter((m) => m !== sentMethod);
  if (alsoNamed.length === 0) return gatedMethod;
  return named.includes(sentMethod)
    ? `${sentMethod} (also naming ${alsoNamed.join(', ')})`
    : `${named.join(', ')} (sent as ${sentMethod})`;
}

/** How many methods a one-line note lists before it counts the rest (`writeForShortNote`). */
const NOTE_METHODS_LISTED = 3;

/**
 * What `writeForNote` adds when the request is gated as the strongest method because its body may
 * carry a method override that cannot be read (`bodyOverrideUnread`): `named` is then the list the
 * request names (`writeMethodsShown`), and the text says the method was not read, not that the
 * request deletes.
 */
export const UNREAD_OVERRIDE_NOTE = ' (its body may name another method, which this check cannot read, so the request counts as the strongest write)';

/**
 * `writeForNote` for the one line a run report collects (`collectWriteNotes` keeps 300
 * characters): a request can name up to 26 methods, and listing them all pushes the URL out of
 * the line. The method the call is gated as and the one it sends are always named, the gated
 * one first; only the others are counted, so the write the grant is missing is never in the
 * counted rest.
 */
export function writeForShortNote(sentMethod: string, gatedMethod: string, named: readonly string[], unread = false): string {
  if (unread) return `${writeForShortNote(sentMethod, sentMethod, named)}${UNREAD_OVERRIDE_NOTE}`;
  const sends = named.includes(sentMethod);
  const kept = [gatedMethod, ...named.filter((m) => m !== gatedMethod)].filter((m) => !(sends && m === sentMethod));
  // Counted only when something is left over: what fits is listed as the refusals list it.
  if (kept.length <= NOTE_METHODS_LISTED) return writeForNote(sentMethod, gatedMethod, named);
  const listed = kept.slice(0, NOTE_METHODS_LISTED);
  const more = ` and ${String(kept.length - listed.length)} more`;
  return sends
    ? `${sentMethod} (also naming ${listed.join(', ')}${more})`
    : `${listed.join(', ')}${more} (sent as ${sentMethod})`;
}

/**
 * A header name a note or a refusal may quote: a header-name token of at most 64 characters.
 * The name was written by a model, so anything else is counted, never quoted.
 */
const NOTE_HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,64}$/;

/**
 * Every refused header as one phrase, so the next attempt does not meet a second: up to three
 * valid names quoted, the rest counted, and the names that are not valid header names counted
 * apart, never quoted.
 */
export function headerListForNote(names: readonly string[]): string {
  if (names.length === 0) return 'no header';
  const valid = names.map((n) => n.trim()).filter((n) => NOTE_HEADER_NAME.test(n));
  const invalid = names.length - valid.length;
  if (valid.length === 0) {
    return invalid === 1 ? 'a header with a name that is not a valid header name' : `${String(invalid)} headers with names that are not valid header names`;
  }
  const count = (n: number): string => (n === 1 ? 'one' : String(n));
  const parts = valid.slice(0, 3).map((n) => `"${n}"`);
  if (valid.length > 3) parts.push(`${count(valid.length - 3)} more`);
  if (invalid > 0) parts.push(invalid === 1 ? 'one with a name that is not a valid header name' : `${String(invalid)} with names that are not valid header names`);
  const last = parts.pop() ?? '';
  return `${names.length > 1 ? 'the headers' : 'a header'} ${parts.length === 0 ? last : `${parts.join(', ')} and ${last}`}`;
}

/**
 * What the model is told when a write the field table holds is refused: the entry's fixed reason
 * (`OUTBOUND_EFFECT_FIELDS`), the words the owner's question shows. Engine text, never the
 * caller's words.
 */
export function effectHeldNote(says: string): string {
  return `Why it is held: ${says}.`;
}

/**
 * The headers a reviewed grant refused this call for, or `undefined`. Only when the headers
 * are THE reason: the same call without them would be granted, and is no write the
 * outbound-effect table holds back from every grant. Otherwise naming a header would point
 * away from what is not granted. `input` is the call as written, with its own method: a
 * method-override header is then named as the header it is. Names, never values.
 */
export function refusedReviewedHeaders(input: unknown, contract: CapabilityContract | undefined): string[] | undefined {
  if (!followsReviewedRules(contract) || input === null || typeof input !== 'object') return undefined;
  const { headers, ...rest } = input as { headers?: unknown; url?: unknown; method?: unknown };
  if (headers === null || typeof headers !== 'object') return undefined;
  const refused = Object.keys(headers).filter((name) => !isReviewedHeaderName(name));
  if (refused.length === 0 || !contractGrants('http_request', rest, contract)) return undefined;
  const { body } = rest as { body?: unknown };
  if (typeof rest.url === 'string') {
    const method = typeof rest.method === 'string' ? rest.method : 'GET';
    if (isOutboundEffectWrite(rest.url, method)) return undefined;
    // The body as given and as the tool sends it, as the gate reads it (`gateBodyReadings` in http.ts).
    const repaired = typeof body === 'string' ? repairStrayCloseTag(body, headers as Readonly<Record<string, string>>) : null;
    const readings = typeof body !== 'string' ? undefined : repaired === null ? body : [body, repaired.body];
    if (isOutboundEffectFieldWrite(rest.url, method, readings, headers as Readonly<Record<string, string>>)) return undefined;
  }
  return refused;
}

/**
 * The line in front of a response a write's redirect turned into a read: a 307/308 to another
 * origin is followed as a GET without the body, so the answer is that GET's, and a 200 there
 * says nothing about the write. `sent` opens it (`<write> was sent`, and a second sending on a
 * redirect of its own origin when there was one). `carried`: a GET from that hop on kept a
 * method override, so it is a write of its own wherever a server reads the override, and "not
 * sent there" would be false.
 */
export function writeFollowedAsReadNote(sent: string, hopUrl: string, carried?: { method: string | undefined; url: string }): string {
  let there = 'the write was not sent there, and the response below answers that GET, not the write.';
  if (carried !== undefined) {
    const what = carried.method === undefined ? 'a method override this check cannot read' : `${carried.method} as a method override`;
    const where = carried.url === hopUrl ? 'that GET carried' : `a redirect after it carried, to ${urlForNote(carried.url)},`;
    there = `${where} ${what}, which a server there may have acted on as a write, and the response below answers the last GET, not the first write.`;
  }
  return `${WRITE_POSSIBLY_LANDED_PREFIX} ${sent} and answered with a redirect to ${urlForNote(hopUrl)}, another origin, ` +
    `where it was followed as a GET without the body: ${there} Check the target system for whether the write was carried out before sending it again.`;
}

/** Why a write a clean-only grant withheld was withheld, when the run counts as after external
 *  content only because nothing records where its workflow came from (`GoverningContract`). */
export const UNRECORDED_ORIGIN_WITHHELD = ' The run counts as having read external content because where its workflow comes from is not recorded, and its grant does not cover writes after that.';

/** `UNRECORDED_GRANT_NOTE` in `lang`. The option it names is the grant dialog's own. `originConfirmable`:
 *  the owner can confirm the workflow as theirs (`origin-confirm.ts`), the narrower way, which is
 *  named instead of the grant's option that also covers runs that really read external content. */
export function unrecordedGrantNotice(lang: 'de' | 'en', originConfirmable = false): string {
  if (originConfirmable) {
    return lang === 'de'
      ? 'Die Freigabe hat die Schreibzugriffe dieses Laufs nicht gedeckt: Woher der Workflow stammt, ist nicht vermerkt, weil er vor einem Update gespeichert wurde. Darum gilt der Lauf, als hätte er fremde Inhalte gelesen. Wähle unter Automation → Workflows bei diesem Workflow „Workflow bestätigen“. Danach läuft er wie ein Workflow, den du gespeichert hast.'
      : 'The grant did not cover this run\'s writes: where the workflow comes from is not recorded, because it was saved before an update. So the run counts as having read external content. Choose “Confirm workflow” for this workflow under Automation → Workflows. After that it runs like a workflow you saved.';
  }
  return lang === 'de'
    ? 'Die Freigabe hat die Schreibzugriffe dieses Laufs nicht gedeckt: Woher der Workflow stammt, ist nicht vermerkt, weil er vor einem Update gespeichert wurde. Darum gilt der Lauf, als hätte er fremde Inhalte gelesen. Öffne den Workflow unter Automation → Workflows, erteile die Freigabe neu und wähle „Auch schreiben, nachdem der Lauf fremde Inhalte gelesen hat“. Das erlaubt die Schreibzugriffe dann auch in Läufen, die wirklich fremde Inhalte gelesen haben.'
    : 'The grant did not cover this run\'s writes: where the workflow comes from is not recorded, because it was saved before an update. So the run counts as having read external content. Open the workflow under Automation → Workflows, give the grant again and choose “Also write after the run has read external content”. That then also allows the writes in runs that really have read external content.';
}

/** Why a run's writes went without its grant when only the workflow's unrecorded origin made the run
 *  count as after external content (`PipelineResult.grantWithheldUnrecorded`), with the owner's way. The owner's
 *  run report says it in the instance's language (`unrecordedGrantNotice`). */
export const UNRECORDED_GRANT_NOTE = unrecordedGrantNotice('en');

/**
 * Names a refused write by verb, host and path, so the next grant can take it in, and the
 * headers when a reviewed grant refused it for them (`refusedReviewedHeaders`).
 * `afterUntrusted`: the grant was withheld because the run counts as after external content;
 * `'unrecorded'` when only its workflow's unrecorded origin makes it count so.
 */
export function ungrantedWriteNote(method: string, url: string, afterUntrusted: boolean | 'unrecorded', refusedHeaders?: readonly string[], hideHost = false, mask: (text: string) => string = (text) => text): string {
  const why = afterUntrusted === 'unrecorded' ? UNRECORDED_ORIGIN_WITHHELD : afterUntrusted ? ' The run read external content before this call, and its grant does not cover writes after that.' : '';
  const header = refusedHeaders === undefined ? '' : ` It sets ${headerListForNote(refusedHeaders)}, which a run under a reviewed grant may not set.`;
  const head = `${UNGRANTED_WRITE_PREFIX} ${method} `;
  const tail = `.${why}${header}`;
  // Masked before it is cut: a stored value cut in part is one no mask knows any more. `mask` is
  // the caller's mask of stored values (the URL may carry them resolved), then credential shapes.
  const shown = maskSecretPatterns(mask(urlWithHidden(url, hideHost, mask)));
  return `${head}${urlWithin(shown, NOTE_LINE_MAX_CHARS - head.length - tail.length)}${tail}`;
}

const HOST_HIDDEN = '(host not shown: its address holds a stored secret)';
const PATH_HIDDEN = '/(path not shown: it holds a stored secret)';

/**
 * `urlForNote`, with the host or the path left out where it would show a stored value, or a part
 * of one, that the mask misses in the parsed URL. What is shown is always the parser's own
 * reading, so the note names the host the request goes to and never shows the query; but the
 * parser rewrites what it reads, and a value rewritten no longer matches its stored form. So the
 * URL is also read in the forms a value can take before the parser rewrites it, and a part that
 * holds a value in one of them is left out, never rewritten:
 *  - as written (`writtenParts`): the host lower-cased or a space in the path percent-encoded;
 *  - a value that runs over a part's edge — into the userinfo or the scheme before the host, the
 *    query or the fragment after the path (`tok@Host`, `h?sig=…`): the mask, run over the part
 *    alone, no longer finds it;
 *  - with the tabs and line breaks the parser drops: a value that holds one;
 *  - percent-decoded: a value written percent-encoded, which the parser keeps encoded.
 * `hideHost`: the caller already knows the host holds a stored secret.
 */
function urlWithHidden(raw: string, hideHost: boolean, mask: (text: string) => string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return '(unparsable URL)';
  }
  const { host, path } = partsHidden(raw, u, hideHost, mask);
  return `${u.protocol}//${host ? HOST_HIDDEN : u.host}${path ? PATH_HIDDEN : u.pathname}`;
}

/**
 * Whether the host of an http or https URL shows a stored value, or a part of one, in any of the
 * forms `urlWithHidden` reads (a value running into the host from the userinfo, written
 * percent-encoded, holding a tab, …). Any other scheme, or a URL that does not parse: false — the
 * caller's own checks decide those.
 */
export function hostShowsStoredValue(raw: string, mask: (text: string) => string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (writtenParts(parserCleaned(raw).text) === undefined) return false;
  return partsHidden(raw, u, false, mask).host;
}

function partsHidden(raw: string, u: URL, hideHost: boolean, mask: (text: string) => string): { host: boolean; path: boolean } {
  const holds = (text: string): boolean => mask(text) !== text;
  const cleaned = parserCleaned(raw);
  const written = writtenParts(cleaned.text);
  let host = hideHost;
  let path = false;
  if (written === undefined) {
    // Not split as the parser splits it (a scheme other than http or https): a stored value the
    // mask finds in the URL in any of its forms leaves both parts out.
    if ([raw, cleaned.text, percentDecoded(cleaned.text), percentDecoded(raw)].some(holds)) host = path = true;
  } else {
    const { text, hostStart, hostEnd, pathEnd } = written;
    const writtenHost = text.slice(hostStart, hostEnd);
    const writtenPath = text.slice(hostEnd, pathEnd);
    const rewritten = (as: string, parsed: string): boolean => holds(as) && as !== parsed;
    // Read as written, the value is whole in a part the parser rewrites.
    if (rewritten(writtenHost, u.host)) host = true;
    if (rewritten(writtenPath, u.pathname)) path = true;
    // Read in each form the parser undoes, the value is whole in a part, or runs over its edge.
    const asRaw = rawCut(raw, cleaned.kept, written);
    const decoded = decodedCut(written);
    // Both at once: a value that holds a tab and is written percent-encoded in part.
    const rawDecoded = decodedCut(asRaw);
    const forms = [asRaw, decoded, rawDecoded];
    for (const form of [written, ...forms]) {
      if (crossesAt(form.text, form.hostStart, mask)) host = true;
      if (crossesAt(form.text, form.pathEnd, mask)) {
        if (form.pathEnd > form.hostEnd) path = true;
        else host = true;
      }
    }
    const rawHost = asRaw.text.slice(asRaw.hostStart, asRaw.hostEnd);
    const rawPath = asRaw.text.slice(asRaw.hostEnd, asRaw.pathEnd);
    // A value holding a tab or a line break: masked as written, not once the parser drops them.
    const lostBreak = (asWritten: string, part: string): boolean => mask(withoutBreaks(mask(asWritten))) !== mask(part);
    if (lostBreak(rawHost, writtenHost)) host = true;
    if (lostBreak(rawPath, writtenPath)) path = true;
    // A value written percent-encoded: the masked part, decoded, still holds it.
    if (holds(percentDecoded(mask(writtenHost)))) host = true;
    if (holds(percentDecoded(mask(writtenPath)))) path = true;
    if (holds(percentDecoded(mask(rawHost)))) host = true;
    if (holds(percentDecoded(mask(rawPath)))) path = true;
    // A value that runs from the host into the path is in neither part alone. Shown whole and as
    // written it is masked whole; with either part left out or rewritten, or written in another
    // form, the other part shows a piece of it.
    const shownWhole = !host && !path && writtenHost === u.host && writtenPath === u.pathname;
    if (pathEnd > hostEnd && (
      (!shownWhole && crossesAt(text, hostEnd, mask))
      || forms.some((form) => form.text !== text && crossesAt(form.text, form.hostEnd, mask))
    )) host = path = true;
  }
  return { host, path };
}

/** A URL read in one form, with where its host starts, where the host ends and where the path ends. */
interface CutUrl { text: string; hostStart: number; hostEnd: number; pathEnd: number }

const BREAKS = /[\t\n\r]/g;
const withoutBreaks = (text: string): string => text.replace(BREAKS, '');

/**
 * Whether the mask finds a stored value in `text` that runs over `at`: masked whole, the text
 * reads otherwise than its two sides masked apart.
 */
function crossesAt(text: string, at: number, mask: (text: string) => string): boolean {
  if (at <= 0 || at >= text.length) return false;
  return mask(text) !== mask(text.slice(0, at)) + mask(text.slice(at));
}

/**
 * The URL as the parser first cleans it: C0 controls and space around it dropped, every tab and
 * line break in it dropped. `kept[i]` is where the i-th character of `text` stood in `raw`.
 */
function parserCleaned(raw: string): { text: string; kept: number[] } {
  let start = 0;
  let end = raw.length;
  while (start < end && raw.charCodeAt(start) <= 0x20) start++;
  while (end > start && raw.charCodeAt(end - 1) <= 0x20) end--;
  const kept: number[] = [];
  let text = '';
  for (let i = start; i < end; i++) {
    const c = raw[i] ?? '';
    if (c === '\t' || c === '\n' || c === '\r') continue;
    kept.push(i);
    text += c;
  }
  return { text, kept };
}

/**
 * The host (with port, without userinfo) and the path of a cleaned http or https URL, cut where
 * the URL parser cuts them: it skips any run of `/` and `\` after the scheme (`https:host`,
 * `https:\\host` read as `https://host`), ends the authority at the first `/`, `\`, `?` or `#`,
 * takes the host after its last `@`, and ends the path at `?` or `#`. Any other scheme: undefined.
 */
function writtenParts(cleaned: string): CutUrl | undefined {
  const m = /^(https?:[/\\]*)([^/\\?#]*)([^?#]*)/i.exec(cleaned);
  if (m === null) return undefined;
  const authority = m[2] ?? '';
  const hostStart = (m[1] ?? '').length + authority.lastIndexOf('@') + 1;
  const hostEnd = (m[1] ?? '').length + authority.length;
  return { text: cleaned, hostStart, hostEnd, pathEnd: hostEnd + (m[3] ?? '').length };
}

/**
 * The URL as written, tabs and line breaks kept, cut where its cleaned form is cut. A cut at the
 * cleaned form's end falls right after its last character, before what the parser drops around it.
 */
function rawCut(raw: string, kept: readonly number[], cut: CutUrl): CutUrl {
  const end = kept.length === 0 ? 0 : (kept[kept.length - 1] ?? 0) + 1;
  const at = (i: number): number => kept[i] ?? end;
  return { text: raw, hostStart: at(cut.hostStart), hostEnd: at(cut.hostEnd), pathEnd: at(cut.pathEnd) };
}

/** A URL percent-decoded, each part apart so the cuts stay where they were. */
function decodedCut(cut: CutUrl): CutUrl {
  const before = percentDecoded(cut.text.slice(0, cut.hostStart));
  const host = percentDecoded(cut.text.slice(cut.hostStart, cut.hostEnd));
  const path = percentDecoded(cut.text.slice(cut.hostEnd, cut.pathEnd));
  const after = percentDecoded(cut.text.slice(cut.pathEnd));
  return { text: before + host + path + after, hostStart: before.length, hostEnd: before.length + host.length, pathEnd: before.length + host.length + path.length };
}

/**
 * Every run of percent escapes decoded as UTF-8, a byte that is no UTF-8 read as U+FFFD: one stray
 * byte does not keep the characters around it encoded.
 */
function percentDecoded(text: string): string {
  return text.replace(/(?:%[0-9a-f]{2})+/gi, (run) =>
    UTF8.decode(Uint8Array.from(run.slice(1).split('%'), (hex) => parseInt(hex, 16))));
}
const UTF8 = new TextDecoder('utf-8', { fatal: false });

/** What a run report keeps of one such line (`collectWriteNotes`). */
const NOTE_LINE_MAX_CHARS = 300;

/**
 * A URL, already masked, cut to fit `budget`, marked with `…`: a long path would otherwise push
 * the reason out of the line the report keeps, and the reason is what says why the write was
 * refused. Cut only after a `/`, so no path segment is kept in part.
 */
function urlWithin(url: string, budget: number): string {
  if (url.length <= budget) return url;
  // However much else the line says, the service stays named: scheme, host and the path's `/`.
  const origin = /^[a-z][a-z0-9+.-]*:\/\/[^/]*\/?/i.exec(url)?.[0] ?? url;
  const cut = url.lastIndexOf('/', budget - 2);
  return `${url.slice(0, Math.max(cut + 1, origin.length))}…`;
}

/**
 * The note for an `http_request` the agent loop refused without a prompt, or '' when the
 * call is not an outbound write. The autonomous posture refuses every method but GET and
 * HEAD, so that is what "write" means here — read as the danger check reads it
 * (`permission-guard.ts`): the effective method, overrides included, so a GET whose
 * `?_method=POST` it refused is named as the write it was refused for. A method or override
 * that is not a method counts as a write there; it is named without its value, which is
 * whatever the request put there. A provider's search sent as a POST is no write here either
 * (`presetReadPost`).
 */
export function headlessRefusalNote(toolName: string, input: unknown, afterUntrusted: boolean | 'unrecorded', contract?: CapabilityContract): string {
  if (toolName !== 'http_request' || input === null || typeof input !== 'object') return '';
  const req = input as { url?: unknown; method?: unknown; headers?: unknown; body?: unknown };
  if (typeof req.url !== 'string') return '';
  const sent = String(req.method ?? 'GET').trim().toUpperCase();
  const headers = req.headers !== null && typeof req.headers === 'object'
    ? Object.fromEntries(Object.entries(req.headers as Record<string, unknown>).map(([k, v]) => [k, String(v)]))
    : {};
  const body = typeof req.body === 'string' ? req.body : undefined;
  const gated = effectiveWriteMethod(sent, headers, req.url, body);
  // A provider's search sent as a POST is no write (`presetReadPost`), read with its headers as
  // written (`searchPostHeaders`), as the guard and the tool read it.
  if (isReadMethod(gated) || presetReadPost({ url: req.url, method: typeof req.method === 'string' ? req.method : undefined, headers: searchPostHeaders(req.headers), body })) return '';
  const shown = gated === null
    ? 'a write whose method or method override is not an HTTP method, to'
    : bodyOverrideUnread(sent, headers, req.url, body)
      ? writeForShortNote(sent, gated, writeMethodsShown(sent, headers, req.url, body), true)
      : writeForShortNote(sent, gated, writeMethodsNamed(sent, headers, req.url, body));
  return `\n${ungrantedWriteNote(shown, req.url, afterUntrusted, refusedReviewedHeaders(input, contract))}`;
}
