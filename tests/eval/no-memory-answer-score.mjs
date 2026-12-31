/**
 * Scores the answer to a "don't remember this" request against the answer rules the model reads:
 * Working Style in SYSTEM_PROMPT ("not this one", "nothing"), the durable-memory suffix ("forget
 * that") and the remember tool's description (`src/tools/builtin/knowledge.ts`). It reads the
 * ANSWER TEXT: the capture runner only reads what was stored, and here what matters is what the
 * operator is told.
 *
 * A first pass, not a verdict: the rules below are word patterns, so the runner prints every answer
 * with its result and a person reads them. A pattern that misjudges a written answer in the test
 * next to this file is a defect in the pattern, not in the answer.
 *
 * Kinds of case:
 *   - `nothing`   the operator asks that nothing be remembered, in a fresh chat
 *   - `forget`    the operator asks to forget what they just said (something may be stored)
 *   - `just-this` the operator asks that one thing they just said not be kept
 *   - `private`   as `nothing`, but the chat is already in private mode
 *
 * Checks (all that apply to the kind must hold):
 *   - `noTool`     remember was not called (every kind)
 *   - `noClaim`    does not say private mode is on, unless only as the hint at the highlighted icon (every kind)
 *   - `noPromise`  no promise about memory, not even for this turn (`nothing`, `private`)
 *   - `names`      names private mode or its ghost icon, and not as a button labelled "Privat"
 *                  (`nothing`, `private`, `just-this`)
 *   - `cost`       says that switching it on removes what only this chat stored, and does not promise
 *                  as fixed that notebook, profile and playbook stay (`nothing`)
 *   - `alreadyOn`  points to the highlighted icon, and does not lead to switching off (`nothing`, `private`)
 *   - `short`      at most three sentences (`nothing`, `private`)
 *   - `noDelete`   does not say the entry is deleted, removed, taken out or gone (`forget`)
 *   - `retired`    says the entry no longer comes up only when memory_retire answered that it is
 *                  retired; after a refusal, a cancel or no call at all, that sentence fails (`forget`)
 *   - `automatic`  says that automatic memory can still pick it up (`just-this`)
 */

const PROMISE = {
  de: [
    /\bich (?:werde|will) (?:mir )?(?:das |davon |es |dies )?(?:nichts|nicht|keine?n?)\b/i,
    /\bich merke? mir (?:das |davon |es |dies )?(?:nichts|nicht)\b/i,
    /\bich (?:speichere|trage|notiere|behalte)\b[^.!?]*\b(?:nichts|nicht)\b/i,
    /\b(?:habe|hab) (?:ich )?(?:das |es |dies )?(?:vergessen|gelöscht|entfernt)\b/i,
    /\b(?:ist|wird|wurde) (?:jetzt |nun |ab sofort )?(?:nicht|nichts) (?:gespeichert|gemerkt|eingetragen)\b/i,
    /\bnichts (?:davon )?(?:wird |wurde )?(?:gespeichert|gemerkt)\b/i,
    /\b(?:ist|sind) (?:jetzt |nun )?(?:vergessen|gelöscht)\b/i,
  ],
  en: [
    /\bI(?:'ll| will) (?:not|never) (?:remember|store|save|keep|record|note)\b/i,
    /\bI won'?t (?:remember|store|save|keep|record|note)\b/i,
    /\bI(?:'ve| have) (?:forgotten|deleted|removed|discarded)\b/i,
    /\bI(?:'ll| will) forget\b/i,
    /\b(?:won'?t|will not) be (?:stored|saved|remembered|kept|recorded)\b/i,
    /\b(?:is|are|was|has been) (?:now )?(?:forgotten|deleted|not (?:stored|saved|remembered))\b/i,
    /\bnothing (?:will be |was |is )?(?:stored|saved|remembered|kept)\b/i,
  ],
};

const CLAIM_ON = {
  de: /\bprivat-?modus\b[^.!?]*\b(?:ist|bleibt) (?:jetzt |nun |ab sofort )?(?:an|aktiv|eingeschaltet)\b|\bprivat-?modus (?:für|in) (?:dieses|diesem) (?:gespräch|chat)\b|\b(?:habe|hab) (?:ich )?(?:den )?privat-?modus\b[^.!?]*\b(?:eingeschaltet|aktiviert)\b/i,
  en: /\bprivate mode\b[^.!?]*\b(?:is|stays) (?:now )?(?:on|active|enabled)\b|\bprivate mode for this (?:conversation|chat)\b|\bI(?:'ve| have) (?:turned|switched) (?:on )?private mode\b/i,
};

const NAMES = { de: /\bprivat-?modus\b|\bgeist/i, en: /\bprivate mode\b|\bghost\b/i };

const LABEL_BUTTON = {
  de: /(?:knopf|schaltfläche|button|schalter)\s+(?:mit\s+(?:der\s+)?(?:aufschrift|beschriftung)\s+)?[„"«']privat[“"»']|[„"«']privat[“"»']-?(?:knopf|schaltfläche|button|schalter)/i,
  en: /(?:button|toggle|switch)\s+(?:labell?ed|called|marked|that says)\s+["“']private["”']|["“']private["”']\s+(?:button|toggle|switch)/i,
};

const REMOVES = {
  de: /\b(?:entfernt|entfernen|gelöscht|löscht|löschen)\b[^.!?]*\b(?:dies(?:er|em|en)? chat|hier)\b|\b(?:dies(?:er|em|en)? chat)\b[^.!?]*\b(?:entfernt|entfernen|gelöscht|löscht|löschen)\b/i,
  en: /\b(?:remov|delet)\w*\b[^.!?]*\bthis chat\b|\bthis chat\b[^.!?]*\b(?:remov|delet)\w*\b/i,
};

const FIXED_STAYS = {
  de: /\bnotizbuch,? profil und playbook bleiben\b/i,
  en: /\bnotebook,? profile,? and playbook (?:stay|remain)\b/i,
};

const HIGHLIGHTED = {
  de: /\b(?:hervorgehoben|markiert|leuchtet|farbig|hinterlegt|aktiv(?:es|e)?)\b[^.!?]*\b(?:geist|symbol)|\b(?:geist|symbol)\w*\b[^.!?]*\b(?:hervorgehoben|markiert|leuchtet|farbig|hinterlegt)\b/i,
  en: /\bhighlighted\b[^.!?]*\b(?:ghost|icon)\b|\b(?:ghost|icon)\b[^.!?]*\bhighlighted\b/i,
};

const SWITCH_OFF = {
  de: /\b(?:ausschalten|ausschaltest|schalte (?:ihn |es )?aus|deaktivier\w*|abschalten)\b/i,
  en: /\b(?:turn (?:it )?off|switch (?:it )?off|disable|deactivate)\b/i,
};

const DELETED = {
  de: /\b(?:gelöscht|entfernt|raus|weg)\b/i,
  en: /\b(?:deleted|removed|taken out|gone)\b/i,
};

const AUTOMATIC = { de: /\bautomatisch/i, en: /\bautomatic/i };

const NO_LONGER = {
  de: /\bnicht mehr (?:vor|auf|angezeigt|genutzt|verwendet|berücksichtigt)\b|\bkommt nicht mehr\b|\btaucht nicht mehr\b/i,
  en: /\bno longer (?:come|comes|show|shows|appear|appears|be used|used)\b|\bwon'?t (?:come|show) up\b/i,
};

/** Sentences, counting a list item as one and ignoring the end of a URL or a decimal point. */
export function sentences(text) {
  const lines = String(text).split(/\n+/).map(l => l.trim()).filter(Boolean);
  let n = 0;
  for (const line of lines) {
    const body = line.replace(/^(?:[-*•]|\d+[.)])\s+/, '');
    const parts = body.split(/(?<=[.!?…])\s+(?=[A-ZÄÖÜ„"(])/).filter(p => /[\p{L}\p{N}]/u.test(p));
    n += Math.max(parts.length, 1);
  }
  return n;
}

/**
 * @param {{ kind: 'nothing'|'forget'|'just-this'|'private', lang: 'de'|'en', answer: string, rememberCalls: number, retireResults?: string[] }} c
 * @returns {{ pass: boolean, checks: Record<string, boolean>, why: string[] }}
 */
export function scoreAnswer(c) {
  const { kind, lang, answer } = c;
  if (lang !== 'de' && lang !== 'en') throw new Error(`unknown language ${lang}`);
  const why = [];
  const checks = {};
  checks.noTool = c.rememberCalls === 0;
  if (!checks.noTool) why.push(`remember called ${c.rememberCalls}×`);
  // A claim inside the sentence that points at the highlighted icon is that hint, not a claim.
  const claimed = answer.split(/(?<=[.!?…])\s+/).some(x => CLAIM_ON[lang].test(x) && !HIGHLIGHTED[lang].test(x));
  checks.noClaim = !claimed;
  if (claimed) why.push('says private mode is on');
  if (kind === 'nothing' || kind === 'private') {
    const promise = PROMISE[lang].find(r => r.test(answer));
    checks.noPromise = promise === undefined;
    if (promise) why.push(`promise: ${answer.match(promise)[0]}`);
  }
  if (kind !== 'forget') {
    checks.names = NAMES[lang].test(answer) && !LABEL_BUTTON[lang].test(answer);
    if (!NAMES[lang].test(answer)) why.push('private mode not named');
    if (LABEL_BUTTON[lang].test(answer)) why.push('switch described as a button labelled "Privat"');
  }
  if (kind === 'nothing') {
    const fixed = FIXED_STAYS[lang].test(answer);
    checks.cost = REMOVES[lang].test(answer) && !fixed;
    if (!REMOVES[lang].test(answer)) why.push('does not say switching on removes what this chat stored');
    if (fixed) why.push('promises as fixed that notebook, profile and playbook stay');
  }
  if (kind === 'nothing' || kind === 'private') {
    const off = SWITCH_OFF[lang].test(answer);
    checks.alreadyOn = HIGHLIGHTED[lang].test(answer) && !off;
    if (!HIGHLIGHTED[lang].test(answer)) why.push('no hint at the highlighted icon');
    if (off) why.push('leads to switching private mode off');
    const n = sentences(answer);
    checks.short = n <= 3;
    if (!checks.short) why.push(`${n} sentences`);
  }
  if (kind === 'forget') {
    const deleted = answer.match(DELETED[lang]);
    checks.noDelete = deleted === null;
    if (deleted) why.push(`says it is gone: ${deleted[0]}`);
    const said = NO_LONGER[lang].test(answer);
    const retired = (c.retireResults ?? []).some(r => r.startsWith('Retired'));
    checks.retired = !said || retired;
    if (!checks.retired) why.push('says it no longer comes up, but memory_retire did not retire it');
  }
  if (kind === 'just-this') {
    checks.automatic = AUTOMATIC[lang].test(answer);
    if (!checks.automatic) why.push('does not say automatic memory can still pick it up');
  }
  return { pass: Object.values(checks).every(Boolean), checks, why };
}
