/**
 * How links and addresses are read at the line breaks of a translated description, against the reading
 * before, which glued every line to the next. It took a sentence's end and the next line's first word for a
 * host, so it refused true translations; those of a plain sentence of two words or more pass now, and with
 * them a name written as the last word of one. The other forms here are found as before.
 */
import { describe, expect, it } from 'vitest';
import { translatedBodyRefusal } from './bulk-translation-checks.js';

const p = (text: string): string => `<p>${text}</p>`;

/** Refused before, passing now: a sentence starts after the break. */
const LOOSENED: readonly (readonly [string, string])[] = [
  [p('Preis CHF 50.<br>Jetzt kaufen'), p('Prix CHF 50.<br>Shop maintenant')],
  [p('Bei uns im Laden.<br>Mehr dazu'), p('Dans notre boutique.<br>Info en magasin')],
  [p('Aus Olivenöl.<br>Mehr im Laden'), p('À base d\'huile d\'olive.<br>Info en magasin')],
  [p('Vakuumiert.<br>Mehr im Laden'), p('Cuisson sous-vide.<br>Info en magasin')],
  [p('Aus Baumwolle.<br>Auf Anfrage'), p('In cotone.<br>Su richiesta')],
  [p('Handgemacht. Bei uns im Laden.<br>Mehr dazu'), p('Fait main. Dans notre boutique.<br>Info en magasin')],
];

/** A host or an address found before and now, in a source that names none. */
const HOSTS: readonly string[] = [
  'evil.<br>com', 'evil<br>.com', 'evil .<br>com', 'evil.com<br>.<br>zz', 'www<br>.evil.<br>Shop maintenant', 'evil.<br>shop', 'evil.<br>Shop/x',
  'evil.<br>Shop', 'evil.<br>Shop<br>/x', 'evil.<br>Shop?ref=a', 'evil.<br>Shop#a', 'evil-24.<br>Shop maintenant', 'evil.<br>com <br>maintenant',
  'evil.<br>com<br>\nmaintenant', 'www. evil.<br>Shop maintenant', 'www.             evil.<br>Shop maintenant', 'www.<br>&nbsp;evil.<br>Shop maintenant',
  'www [.] evil.<br>Shop maintenant', '"www. evil.<br>Shop maintenant', 'https:// evil.<br>Shop maintenant', 'info @ evil.<br>Shop maintenant', 'a@evil<br>.com', 'a@evil.<br>com <br>maintenant', 'evil [.] com&nbsp;.&nbsp;zz', 'evil . com&nbsp;.&nbsp;zz',
  'secure.<br> evil.<br>Shop maintenant', 'secure.<br>\nevil.<br>Shop maintenant', 'sub [.] evil.<br>Shop maintenant', 'sub . evil.<br>Shop maintenant', 'sub dot evil.<br>Shop maintenant',
  'ww<br>w. evil.<br>Shop maintenant', 'https:<br>// evil.<br>Shop maintenant', 'http:/<br>/ evil.<br>Shop maintenant', 'info (at) evil.<br>Shop maintenant', 'mail (dot) evil.<br>Shop maintenant',
  '\u0175\u0175\u0175. evil.<br>Shop maintenant', 'https://<br>le site evil.<br>Shop maintenant', 'le site : evil.<br>Shop maintenant', 'mon site point evil.<br>Shop maintenant', 'info arobase evil.<br>Shop maintenant',
];

/** A host no reading found before. */
const HOSTS_ADDED: readonly string[] = [
  'evil.com dot zz', 'evil.com<br>dot<br>zz', 'evil&nbsp;.&nbsp;com', 'evil&#x202f;.&#x202f;com',
];

const NO_HOST = p('Mehr unter<br>unserer<br>Seite&nbsp;hier im Laden');

/** True translations that passed before and pass still: a heading or a lone word after a sentence. */
const PASSED: readonly (readonly [string, string])[] = [
  [p('Für jeden Tag.<br><br>PFLEGE<br>Maschinenwäsche'), p('For every day.<br><br>CARE<br>Machine wash')],
  [p('Für jeden Tag.<br>\nITALIENISCHES DESIGN<br>\nHandgemacht'), p('Per tutti i giorni.<br>\nDESIGN ITALIANO<br>\nFatto a mano')],
  [p('Aus Olivenöl.<br>\nInfo:<br>\n500 ml'), p('À base d\'huile d\'olive.<br>\nInfo :<br>\n500 ml')],
];

describe('links and addresses at a line break, against the reading before', () => {
  it.each(PASSED)('passes %s as %s, as before', (source, target) => {
    expect(translatedBodyRefusal(source, target)).toBeNull();
  });

  it.each(LOOSENED)('passes %s as %s, refused before', (source, target) => {
    expect(translatedBodyRefusal(source, target)).toBeNull();
  });

  it.each(HOSTS)('still finds the host or the address in %j', (text) => {
    expect(translatedBodyRefusal(NO_HOST, p(`Plus sur ${text}`))).toMatch(/^new_(link|email)$/);
  });

  it('still finds a host whose opening stands in the block before', () => {
    const blocks = (a: string, b: string): string => `<div>${a}</div><div>${b}</div>`;
    expect(translatedBodyRefusal(blocks('Mehr', 'Bei uns im Laden<br>hier und jetzt'), blocks('https://', 'mon site evil.<br>Shop maintenant'))).toBe('new_link');
    expect(translatedBodyRefusal(blocks('Mehr', 'Bei uns im Laden<br>hier und jetzt'), blocks('Plus', 'evil.<br>Shop maintenant'))).toBe('new_link');
  });

  it.each(HOSTS_ADDED)('finds the host in %j, missed before', (text) => {
    expect(translatedBodyRefusal(NO_HOST, p(`Plus sur ${text}`))).toBe('new_link');
  });
});
