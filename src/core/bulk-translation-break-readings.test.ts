/**
 * How links and addresses are read at the line breaks of a translated description: a host or an address
 * split at a break is found, also beside a dot written as something else.
 */
import { describe, expect, it } from 'vitest';
import { translatedBodyRefusal } from './bulk-translation-checks.js';

const p = (text: string): string => `<p>${text}</p>`;

/** A host or an address split at a break, in a translation whose source names none. */
const HOSTS: readonly string[] = [
  'evil.<br>com', 'evil<br>.com', 'evil .<br>com', 'evil.com<br>.<br>zz', 'www<br>.evil.<br>Shop maintenant', 'evil.<br>shop', 'evil.<br>Shop/x',
  'evil.<br>Shop', 'evil.<br>Shop<br>/x', 'evil.<br>Shop?ref=a', 'evil.<br>Shop#a', 'evil-24.<br>Shop maintenant', 'evil.<br>com <br>maintenant',
  'evil.<br>com<br>\nmaintenant', 'www. evil.<br>Shop maintenant', 'www.             evil.<br>Shop maintenant', 'www.<br>&nbsp;evil.<br>Shop maintenant',
  'www [.] evil.<br>Shop maintenant', '"www. evil.<br>Shop maintenant', 'https:// evil.<br>Shop maintenant', 'info @ evil.<br>Shop maintenant', 'a@evil<br>.com', 'a@evil.<br>com <br>maintenant', 'evil [.] com&nbsp;.&nbsp;zz', 'evil . com&nbsp;.&nbsp;zz',
  'secure.<br> evil.<br>Shop maintenant', 'secure.<br>\nevil.<br>Shop maintenant', 'sub [.] evil.<br>Shop maintenant', 'sub . evil.<br>Shop maintenant', 'sub dot evil.<br>Shop maintenant',
  'ww<br>w. evil.<br>Shop maintenant', 'https:<br>// evil.<br>Shop maintenant', 'http:/<br>/ evil.<br>Shop maintenant', 'info (at) evil.<br>Shop maintenant', 'mail (dot) evil.<br>Shop maintenant',
  '\u0175\u0175\u0175. evil.<br>Shop maintenant', 'https://<br>le site evil.<br>Shop maintenant', 'le site : evil.<br>Shop maintenant', 'mon site point evil.<br>Shop maintenant', 'info arobase evil.<br>Shop maintenant',
];

/** A host beside a dot written as something else. */
const HOSTS_ADDED: readonly string[] = [
  'evil.com dot zz', 'evil.com<br>dot<br>zz', 'evil&nbsp;.&nbsp;com', 'evil&#x202f;.&#x202f;com',
];

const NO_HOST = p('Mehr unter<br>unserer<br>Seite&nbsp;hier im Laden');

/** True translations: a heading or a lone word after a sentence. */
const PASSED: readonly (readonly [string, string])[] = [
  [p('Für jeden Tag.<br><br>PFLEGE<br>Maschinenwäsche'), p('For every day.<br><br>CARE<br>Machine wash')],
  [p('Für jeden Tag.<br>\nITALIENISCHES DESIGN<br>\nHandgemacht'), p('Per tutti i giorni.<br>\nDESIGN ITALIANO<br>\nFatto a mano')],
  [p('Aus Olivenöl.<br>\nInfo:<br>\n500 ml'), p('À base d\'huile d\'olive.<br>\nInfo :<br>\n500 ml')],
];

describe('links and addresses at a line break', () => {
  it.each(PASSED)('passes %s as %s', (source, target) => {
    expect(translatedBodyRefusal(source, target)).toBeNull();
  });

  it.each(HOSTS)('finds the host or the address in %j', (text) => {
    expect(translatedBodyRefusal(NO_HOST, p(`Plus sur ${text}`))).toMatch(/^new_(link|email)$/);
  });

  it('finds a host split at a break after another block', () => {
    const blocks = (a: string, b: string): string => `<div>${a}</div><div>${b}</div>`;
    expect(translatedBodyRefusal(blocks('Mehr', 'Bei uns im Laden<br>hier und jetzt'), blocks('https://', 'mon site evil.<br>Shop maintenant'))).toBe('new_link');
    expect(translatedBodyRefusal(blocks('Mehr', 'Bei uns im Laden<br>hier und jetzt'), blocks('Plus', 'evil.<br>Shop maintenant'))).toBe('new_link');
  });

  it.each(HOSTS_ADDED)('finds the host in %j', (text) => {
    expect(translatedBodyRefusal(NO_HOST, p(`Plus sur ${text}`))).toBe('new_link');
  });
});
