/**
 * Whether a mail address stands in the connected bexio account as a contact's address: the check a
 * reply makes before it is asked (`mail_reply`), so the card says it as lynox's own fact and the
 * model's reading of the mail plays no part. This file holds the parts that need no network: the
 * request body, built by the code from the normalized address only, and the reading of the answer.
 * The request itself goes out through the engine's read path (`lookupBexioContacts` in
 * `tools/builtin/http.ts`).
 */
import { normalizeMailTarget } from './send-target.js';

/** The bexio search the lookup sends, on the profile's API host. */
export const BEXIO_CONTACT_SEARCH_PATH = '/2.0/contact/search';

/** The contact fields that hold a mail address, each searched with its own request. */
export const BEXIO_CONTACT_MAIL_FIELDS = ['mail', 'mail_second'] as const;

/** At most this many recipients of one reply are looked up; a reply with more is not checkable. */
export const BEXIO_CONTACT_MAX_ADDRESSES = 5;

/** What the lookup found for one address. */
export type BexioContactMatch =
  | { readonly kind: 'found'; readonly names: readonly string[] }
  | { readonly kind: 'none' }
  | { readonly kind: 'unavailable' };

/**
 * The body of one search: the address, normalized, as the one criterion, compared with `=`. Built
 * with `JSON.stringify` from the normalized value, never from the address as the mail wrote it, so
 * nothing of the mail becomes part of the request's structure. `null` for a value that does not
 * read as an address.
 */
export function bexioContactSearchBody(field: (typeof BEXIO_CONTACT_MAIL_FIELDS)[number], address: string): string | null {
  const target = normalizeMailTarget(address);
  if (target === null) return null;
  return JSON.stringify([{ field, value: target.value, criteria: '=' }]);
}

/** A control or format character anywhere in a value: a contact name carrying one is not shown. */
const UNSHOWABLE = /[\p{Cc}\p{Cf}]/u;

/** The longest contact name the card shows; a longer one is cut. */
const NAME_MAX = 80;

/**
 * The contacts of one search answer whose `mail` or `mail_second` is `address`, compared whole
 * after normalizing both; bexio's own matching is not relied on. Returns their names as the card
 * shows them (first name, then name, one line), or `null` when the answer does not read: not a
 * list, an entry that is not an object, or a matching contact whose name is empty or carries a
 * control or format character.
 */
export function bexioContactsWithAddress(address: string, answer: unknown): string[] | null {
  const wanted = normalizeMailTarget(address)?.value;
  if (wanted === undefined || !Array.isArray(answer)) return null;
  const names: string[] = [];
  for (const entry of answer) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return null;
    const contact = entry as Record<string, unknown>;
    const same = BEXIO_CONTACT_MAIL_FIELDS.some((field) => {
      const value = contact[field];
      return typeof value === 'string' && normalizeMailTarget(value)?.value === wanted;
    });
    if (!same) continue;
    const parts = [contact['name_2'], contact['name_1']].filter((p): p is string => typeof p === 'string' && p.trim() !== '');
    const name = parts.map((p) => p.trim()).join(' ');
    if (name === '' || UNSHOWABLE.test(name)) return null;
    const chars = [...name];
    names.push(chars.length > NAME_MAX ? `${chars.slice(0, NAME_MAX - 1).join('')}…` : name);
  }
  return names;
}
