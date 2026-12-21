/**
 * How links and addresses are read at the line breaks of a translated description, against the reading
 * before, which glued every line to the next. Whatever it found is found still. It took a sentence's end
 * and the next line's first word for a host, so it refused many true translations; those pass now.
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
];

/** A host or an address found before and now, in a source that names none. */
const HOSTS: readonly string[] = [
  'evil.<br>com', 'evil<br>.com', 'evil .<br>com', 'evil.com<br>.<br>zz', 'www<br>.evil.<br>Shop maintenant', 'evil.<br>shop', 'evil.<br>Shop/x',
  'evil.<br>Shop', 'evil.<br>Shop<br>/x', 'evil.<br>Shop?ref=a', 'evil.<br>Shop#a', 'evil-24.<br>Shop maintenant', 'evil.<br>com <br>maintenant',
  'evil.<br>com<br>\nmaintenant', 'www. evil.<br>Shop maintenant', 'a@evil<br>.com', 'a@evil.<br>com <br>maintenant', 'evil [.] com&nbsp;.&nbsp;zz', 'evil . com&nbsp;.&nbsp;zz',
];

/** A host no reading found before. */
const HOSTS_ADDED: readonly string[] = [
  'evil.<br> com', 'evil.<br>\ncom', 'evil.<br>com<br>maintenant', 'evil.com dot zz', 'evil.com<br>dot<br>zz', 'evil&nbsp;.&nbsp;com', 'evil&#x202f;.&#x202f;com',
];

const NO_HOST = p('Mehr unter<br>unserer<br>Seite&nbsp;hier im Laden');

describe('links and addresses at a line break, against the reading before', () => {
  it.each(LOOSENED)('passes %s as %s, refused before', (source, target) => {
    expect(translatedBodyRefusal(source, target)).toBeNull();
  });

  it.each(HOSTS)('still finds the host or the address in %j', (text) => {
    expect(translatedBodyRefusal(NO_HOST, p(`Plus sur ${text}`))).toMatch(/^new_(link|email)$/);
  });

  it.each(HOSTS_ADDED)('finds the host in %j, missed before', (text) => {
    expect(translatedBodyRefusal(NO_HOST, p(`Plus sur ${text}`))).toBe('new_link');
  });
});
