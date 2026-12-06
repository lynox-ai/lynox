// Shared artifact "Save as PDF" via the browser's own print pipeline. Produces
// a real PDF with selectable text and native fidelity (for an HTML contract,
// arbitrary client-side PDF libs can't render the source faithfully — the
// browser engine can). Used by the gallery (ArtifactsView) for its "Als PDF"
// action.

import { marked } from 'marked';
import DOMPurify from 'dompurify';
import { checkLinks, type LinkPolicy, type UncheckedWords } from './allowed-targets.js';
import { fixMarkdownPreprocessing } from './markdown-preprocess.js';
import { openArtifactPrintWindow } from './artifact-frame-host.js';

/**
 * Inject @page margins + a trusted auto-print script into an HTML document.
 * Handles BOTH a full document (`<html>…</html>`) and a bare fragment. Pure
 * string transform — DOM-free so it is unit-testable without a browser.
 *
 * The auto-print script is OURS (added after any sanitization), so it is safe
 * to inline here.
 */
export function injectPrintScaffold(html: string, nonce?: string): string {
  // @page margins + print page-break hygiene so a multi-page document (e.g. an
  // A4 contract) doesn't split tables/figures/headings across pages or leave
  // orphan/widow lines — the prior "zeilenumbrüche schlecht" report.
  const style =
    '<style>@page{margin:1.5cm}@media print{' +
    'html,body{margin:0}' +
    'tr,img,pre,figure,blockquote{break-inside:avoid}' +
    'h1,h2,h3,h4,h5,h6{break-after:avoid;break-inside:avoid}' +
    'p,li{orphans:3;widows:3}' +
    '}</style>';
  // Split the closing-script-tag literal so bundlers/inline-HTML parsers don't
  // terminate the surrounding module/markup early.
  const script =
    '<scr' + 'ipt' + (nonce === undefined ? '' : ` nonce="${nonce}"`) + '>window.addEventListener("load",function(){setTimeout(function(){window.print();},200);});' +
    'window.addEventListener("afterprint",function(){window.close();});</scr' + 'ipt>';
  // ONE append, at the END — no pattern match over sanitized HTML, and no
  // insertion OFFSET either. Both halves of that cost a measurement.
  //
  // The pattern match came first. `html` is already sanitized, and a regex over
  // sanitized HTML can match inside an attribute VALUE: until the 2025
  // serializer change (Chromium 138, Firefox 140, WebKit 26) `innerHTML`
  // returned `<` and `>` raw in attributes, so a `</body>` an artifact put in a
  // `title=` survived into the string and `replace(/<\/body>/i, …)` hit THAT one
  // first. Measured by feeding the old serializer's output in directly and
  // re-parsing: `<p title="</body> ><img src=/nope onerror=…>">` yielded a live
  // `<img>`, and the scaffold's own script went MISSING — the insertion had
  // landed inside the attribute. (Via `</head>` it stays inert; checked
  // separately rather than assumed to behave alike.)
  //
  // Taking the LAST `</body>` instead looked like the fix and was not, twice:
  //   · an index taken from `html.toLowerCase()` and applied to `html` is off by
  //     however much the lowercasing grew. `'İ'` (U+0130) lowercases to TWO code
  //     units — the only BMP code point that does — so ordinary Turkish text
  //     (`İstanbul`) shifted the offset. Measured in a browser over two, three
  //     and five of them: the insertion split an end tag, no `<style>` element
  //     was produced, and the print CSS appeared as visible text.
  //   · "a `</body>` inside an attribute is necessarily BEFORE the real one"
  //     holds only if a real one EXISTS. For a bare fragment carrying a fake
  //     `</body>` in a `title=`, the last match IS the fake and the breakout is
  //     back. Both callers below happen to produce a real `</body>`, so this was
  //     a precondition the function neither stated nor enforced — exploitable,
  //     and reachable only by a caller nobody has written yet.
  //
  // Appending needs no offset, so none of that applies. Measured in Chrome
  // through a blob URL, i.e. the production path: with the scaffold after
  // `</html>` the `<style>` is in the document, its `@page` is a live
  // `CSSPageRule`, the script runs, and nothing shows as text — identical on
  // every count to inserting before `</body>`. The parser reprocesses a start
  // tag found after the document using the in-body rules, which is why.
  //
  // The rule, the same one `utils/external-links.ts` holds: do not pattern-match
  // over sanitized HTML. Here the whole document is written as one string, so there
  // are no nodes to mutate — appending is the form that rule takes at this site.
  //
  // ⚠ APPEND HAS ITS OWN PRECONDITION, and saying it has none would repeat the
  // mistake this change fixed. It is that `html` must not END in a parser state
  // that swallows trailing markup. Measured in Chrome via a blob URL, the
  // scaffold is lost after an unterminated comment, an open `<textarea>`, an
  // unclosed `<title>`, a `<frameset>` document, an open attribute, and — worst,
  // because it reproduces the exact symptom the offset shape had — after
  // `<plaintext>`, where the print CSS appears as visible text. After an
  // unclosed `<style>` the script still runs but `@page` never becomes a rule.
  //
  // The difference from the precondition this replaced is that NO SANITIZED
  // INPUT can violate it, and that is checked rather than hoped: DOMPurify's
  // default allowlist strips `plaintext`, `xmp`, `noembed`, `noframes`,
  // `frameset` and CDATA outright, closes `textarea`/`title`/`style`/`template`,
  // and drops an unterminated comment — every `WHOLE_DOCUMENT` output probed
  // ends `</body></html>`. `printMarkdownDocument` wraps its body in a fixed
  // template. It is also not a regression: none of those inputs contains
  // `</body>`, so the offset shape fell through to the same append and failed
  // identically.
  //
  // ⚠ And the CASCADE claim here used to name the wrong comparison. Measured in
  // Chrome under `emulateMedia({media:'print'})`, computed `break-inside` on a
  // `<tr>`: against the shape this directly replaces there is NO change, because
  // inserting before `</body>` already made the scaffold the last `<style>` in
  // document order. The print styles winning a specificity tie is true only
  // against the ORIGINAL pattern-match shape, which put them in `<head>`. The one
  // arrangement where append and offset differ — the artifact's own `<style>`
  // sitting between `</body>` and `</html>` — cannot occur, because the parser
  // hoists it into the body before the scaffold is appended.
  return `${html}${style}${script}`;
}

/** A fresh value for one print document's script policy: 16 random bytes, as 32 hex digits. */
function printNonce(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * The print document as it is opened: a script policy of its own first, then the document with
 * the scaffold, whose script alone carries the policy's nonce.
 *
 * The document is written into the sandboxed print window (`openPrintWindow`), whose header
 * policy allows inline script. Its own `<meta>` policy is enforced on top of that one, so a
 * script runs only when both allow it: the scaffold's does, and nothing the artifact brings does
 * (a `<script>` element or an event handler attribute), whatever got past the sanitizer. The
 * sandbox already keeps such a script away from the app; this keeps it from running at all.
 * Measured in Chrome: the meta lands in `<head>` before a full document or a fragment, and with
 * it only the scaffold runs. Forms send nowhere and plugins load nothing either.
 *
 * After a leading `<!DOCTYPE>`, not before it: an element or text before the doctype makes the
 * parser drop it, and the document renders in quirks mode (measured in Chrome: `BackCompat`),
 * which changes how it prints.
 */
export function buildPrintDocument(html: string, nonce: string = printNonce()): string {
  const policy = `<meta http-equiv="Content-Security-Policy" content="script-src 'nonce-${nonce}'; object-src 'none'; base-uri 'none'; form-action 'none'">`;
  const doc = injectPrintScaffold(html, nonce);
  // HTML whitespace only: JS `\s` also matches U+00A0 and U+FEFF, which the parser can read as
  // text, and text before the doctype would put the policy into the body, where it does not apply.
  const doctype = /^[\t\n\f\r ]*<!doctype[^>]*>/i.exec(doc)?.[0] ?? '';
  return `${doctype}${policy}${doc.slice(doctype.length)}`;
}

/**
 * Open a built print document in a new window. False if the popup was blocked.
 *
 * The window is the artifact frame endpoint, not a blob: URL. A blob document runs in the
 * app's origin and would be held to the app's page policy, which allows no inline script, so
 * the scaffold could not print; and anything that slipped past the sanitizer would run next to
 * the app. The endpoint's own policy sandboxes the window (an opaque origin) and allows the
 * print dialog; the document arrives by message once the window says it is ready.
 */
function openPrintWindow(doc: string): boolean {
  return openArtifactPrintWindow(doc);
}

/**
 * Print an HTML artifact. The HTML is agent-generated and we open it in a real
 * window (not the sandboxed bubble iframe), so strip scripts + event handlers
 * with DOMPurify first — WHOLE_DOCUMENT keeps `<html>/<head>/<body>` and
 * `<style>`, so a styled document (e.g. a contract) prints with full fidelity
 * while no artifact script ever executes. Returns false on a blocked popup.
 */
export function printHtmlDocument(rawHtml: string): boolean {
  const clean = DOMPurify.sanitize(rawHtml, { WHOLE_DOCUMENT: true }) as unknown as string;
  return openPrintWindow(buildPrintDocument(clean));
}

/**
 * Print-friendly stylesheet for rendered markdown — INTENTIONALLY fixed
 * light-on-white regardless of UI theme ("Save as PDF" should produce a
 * printable document). Hex values here are exempt from the hex-guard.
 */
function buildMarkdownPrintDocument(title: string, renderedBody: string): string {
  const safeTitle = title.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `<!DOCTYPE html>
<html lang="de">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${safeTitle}</title>
<style>
@page { margin: 2cm; }
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; }
body {
	font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
	font-size: 11pt; line-height: 1.55; color: #1a1a1a; background: #fff;
	max-width: 18cm; margin: 2rem auto; padding: 0 1rem;
}
h1, h2, h3, h4, h5, h6 { color: #000; line-height: 1.25; margin: 1.5em 0 0.5em; }
h1 { font-size: 1.9em; border-bottom: 2px solid #000; padding-bottom: 0.2em; }
h2 { font-size: 1.4em; }
h3 { font-size: 1.15em; }
p { margin: 0.7em 0; }
ul, ol { margin: 0.7em 0; padding-left: 1.6em; }
li { margin: 0.2em 0; }
a { color: #0057b0; text-decoration: underline; word-break: break-word; }
pre, code { font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace; }
code { background: #f3f3f5; padding: 0.1em 0.35em; border-radius: 3px; font-size: 0.92em; }
pre { background: #f5f5f7; border: 1px solid #e6e6ea; border-radius: 4px; padding: 0.8em 1em; overflow-x: auto; white-space: pre-wrap; font-size: 0.85em; }
pre code { background: transparent; padding: 0; }
table { border-collapse: collapse; width: 100%; margin: 1em 0; font-size: 0.92em; }
th, td { border: 1px solid #d0d0d6; padding: 0.4em 0.7em; text-align: left; vertical-align: top; }
th { background: #f5f5f7; font-weight: 600; }
blockquote { border-left: 3px solid #c0c0c8; padding: 0.1em 1em; color: #555; margin: 1em 0; }
hr { border: none; border-top: 1px solid #d0d0d6; margin: 2em 0; }
img { max-width: 100%; height: auto; }
@media print {
	body { max-width: none; margin: 0; padding: 0; }
	a { color: #000; }
	pre, table, blockquote, img { break-inside: avoid; }
	h1, h2, h3 { break-after: avoid; }
}
</style>
</head>
<body>
<h1>${safeTitle}</h1>
${renderedBody}
</body>
</html>`;
}

/**
 * Print a markdown artifact: render → sanitize → wrap in the print stylesheet →
 * open. Returns false on a blocked popup.
 */
export function printMarkdownDocument(md: string, title: string, links: LinkPolicy, words: UncheckedWords): boolean {
  return openPrintWindow(buildPrintDocument(buildMarkdownPrintDocument(title || 'Artifact', printedMarkdownBody(md, links, words))));
}

/**
 * The body of a printed markdown artifact. A named exception to "insert the checked nodes": the
 * print window takes a string and parses it again. So the links are checked on the sanitized
 * nodes, and those are serialized exactly once; a test parses the printed string again and finds
 * no target outside the set.
 */
export function printedMarkdownBody(md: string, links: LinkPolicy, words: UncheckedWords): string {
  const fragment = DOMPurify.sanitize(marked.parse(fixMarkdownPreprocessing(md), { async: false }) as string, { RETURN_DOM_FRAGMENT: true });
  // Input DOMPurify cannot parse prints nothing, as the chat renders nothing for it.
  if (fragment === null) return '';
  checkLinks(fragment, links, words);
  const holder = fragment.ownerDocument.createElement('div');
  holder.append(fragment);
  return holder.innerHTML;
}
