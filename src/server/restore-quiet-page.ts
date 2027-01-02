/**
 * The page a browser gets from an instance held quiet after a restore. Every other request keeps
 * the JSON refusal (`RESTORE_QUIET_TEXT`, code `restore_quiet`); only a GET that asks for HTML, the
 * way a browser opening the instance does, gets this page instead. The status stays 503 either way.
 *
 * The page is drawn in the frame of the OAuth pages (`oauth-pages.ts`): no script, no image, no
 * request of any kind, one stylesheet admitted by its hash. It holds one fixed sentence and no
 * number of minutes, because the quiet time lasts until the control plane clears it.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { OAUTH_PAGE_CSP, oauthPageHtml, escapeOAuthHtml, type OAuthText } from './oauth-pages.js';
import { noteLang } from './connect-note.js';

/** The page's one sentence, in the browser's language. */
export const RESTORE_QUIET_PAGE_TEXT: OAuthText = {
  en: 'This instance is being restored and is not available yet. Reload the page later.',
  de: 'Diese Instanz wird gerade wiederhergestellt und ist noch nicht erreichbar. Lade die Seite später neu.',
};

/**
 * Whether a request asks for a page rather than data: a GET whose `Accept` names `text/html` with a
 * weight above zero. A browser opening a page sends that; the web UI's own requests and every API
 * client send `application/json` or a wildcard, which keep the JSON answer.
 */
export function wantsRestoreQuietPage(method: string, accept: string | undefined): boolean {
  if (method !== 'GET' || accept === undefined) return false;
  return accept.split(',').some((part) => {
    const [type = '', ...params] = part.trim().split(';');
    if (type.trim().toLowerCase() !== 'text/html') return false;
    const q = params.map((p) => p.trim().toLowerCase()).find((p) => p.startsWith('q='));
    if (q === undefined) return true;
    const weight = Number(q.slice(2));
    return Number.isFinite(weight) && weight > 0;
  });
}

/** The whole page in one language. */
export function restoreQuietPageHtml(lang: 'de' | 'en'): string {
  return oauthPageHtml(lang, 'lynox', `<p>${escapeOAuthHtml(RESTORE_QUIET_PAGE_TEXT[lang])}</p>`);
}

/**
 * Answers a quiet engine's refusal as the page, 503, in the language of `Accept-Language`.
 * `Vary` names both headers the answer depends on, and `no-store` keeps the page out of every
 * cache: it must not outlive the quiet time.
 */
export function sendRestoreQuietPage(req: IncomingMessage, res: ServerResponse): void {
  const header = req.headers['accept-language'];
  const lang = noteLang(Array.isArray(header) ? header[0] : header);
  res.writeHead(503, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': OAUTH_PAGE_CSP,
    'Vary': 'Accept, Accept-Language',
  });
  res.end(restoreQuietPageHtml(lang));
}
