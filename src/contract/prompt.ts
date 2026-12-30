/**
 * Engine ↔ web-ui wire contract for the engine's own confirmation questions.
 *
 * VENDORED DOWNSTREAM — edit ONLY here (`core/src/contract/`); see `README.md`.
 * The web-ui carries a byte-identical copy (`packages/web-ui/src/lib/contract/`).
 *
 * A confirmation the engine asks for itself (the permission guard, the deep-tier
 * consent, a tool's consent to send or store) is marked with its `ConsentKind` and
 * offers fixed keys, never words. The client decides how the card looks from the
 * marker alone, never from the option texts, and shows each key in its own words.
 * An answer approves only when it is exactly one of the kind's keys: any other text
 * — a label, a word in another language, an older client's `y`, typed text that is
 * not exactly a key — approves nothing.
 *
 * DEPENDENCY-FREE: pure literals, types, and functions.
 */

/** Which of the engine's own confirmations a question is. */
export type ConsentKind = 'guard' | 'guard-read' | 'guard-door' | 'deep' | 'send' | 'google' | 'merge' | 'apply' | 'retire' | 'plan' | 'formula' | 'formula-text';

/** The fixed keys each kind offers, in the order they are shown. */
export const CONSENT_KEYS = {
  guard: ['allow', 'deny'],
  /**
   * The guard's question for a read under `guarded` after content from outside: besides a yes
   * for this one read, a yes for further reads of this host in this chat (`ReadHostYes`).
   */
  'guard-read': ['allow', 'allow-host', 'deny'],
  /**
   * The guard's question for a write through a plugin's own door on a shop (`ConsentDoor`):
   * besides a yes for this one write, a yes that from now on treats this door on this shop like
   * any other write. Only the owner's browser session can give that one; the door it sets is the
   * one the engine stored with the question, never one the answer names.
   */
  'guard-door': ['allow', 'allow-door', 'deny'],
  deep: ['deep', 'balanced', 'cancel'],
  /** A mail to send or a reply. */
  send: ['send', 'cancel'],
  /** A write in a Google service; its button names the action (`ConsentAction`). */
  google: ['confirm', 'cancel'],
  /** Subjects merged into one. */
  merge: ['merge', 'cancel'],
  /** A change to what lynox knows. */
  apply: ['apply', 'cancel'],
  /** Something lynox knows, retired. */
  retire: ['retire', 'cancel'],
  /** A plan to run; text typed instead is a change the person asks for (`consentTakesText`). */
  plan: ['proceed', 'adjust', 'cancel'],
  /** Sheets cells that start like a formula, after content from outside: written as text, as formulas, or not at all. */
  formula: ['as-text', 'as-formulas', 'cancel'],
  /**
   * The same question when some formulas are only counted: writing formulas the person was not
   * shown is not offered. A kind of its own, not a subset, since an answer is read against all
   * of its kind's keys. (Not `text`: that word is how `decideConsent` reports a plan's typed change.)
   */
  'formula-text': ['as-text', 'cancel'],
} as const;

export type ConsentKey = (typeof CONSENT_KEYS)[ConsentKind][number];

const CONSENT_KINDS: readonly ConsentKind[] = ['guard', 'guard-read', 'guard-door', 'deep', 'send', 'google', 'merge', 'apply', 'retire', 'plan', 'formula', 'formula-text'];

/** The code the reply route answers with when a consent got an answer that is none of its keys. */
export const CONSENT_UNRECOGNISED = 'unrecognised_answer';

export function isConsentKind(value: unknown): value is ConsentKind {
  return typeof value === 'string' && (CONSENT_KINDS as readonly string[]).includes(value);
}

/** The key `answer` is, exactly, among `kind`'s keys; anything else is no key at all. */
export function consentAnswer(kind: ConsentKind, answer: unknown): ConsentKey | undefined {
  if (typeof answer !== 'string') return undefined;
  const keys: readonly ConsentKey[] = CONSENT_KEYS[kind];
  return keys.find((key) => key === answer);
}

/**
 * Whether text typed instead of a key is a message of its own rather than an unrecognised
 * answer. Only for a plan: there it is the change the person asks for. It never approves.
 */
export function consentTakesText(kind: ConsentKind): boolean {
  return kind === 'plan';
}

/**
 * What a confirmation is about to do, for the kinds whose button names it (a Google write):
 * the client words the confirming key by it. It decides nothing — the key alone approves.
 */
export type ConsentAction = 'upload' | 'create' | 'move' | 'share' | 'overwrite' | 'append' | 'format' | 'update' | 'delete';

const CONSENT_ACTIONS: readonly ConsentAction[] = ['upload', 'create', 'move', 'share', 'overwrite', 'append', 'format', 'update', 'delete'];

export function isConsentAction(value: unknown): value is ConsentAction {
  return typeof value === 'string' && (CONSENT_ACTIONS as readonly string[]).includes(value);
}

/** A door of a plugin of its own on a shop, as the guard reads it from a write. */
export type ConsentDoorKind = 'wc_ajax' | 'admin_ajax' | 'rest';

/**
 * The door a `guard-door` question offers to treat like any other write: the shop (`host`, the
 * approval's service: the host, with scheme and port where they are not https on the default
 * port), the kind of door, and its name (a REST namespace such as `acme-pay/v1`, or the action of
 * a `wc-ajax` or admin-ajax request). The engine reads it from the request; it is never taken
 * from an answer.
 */
export interface ConsentDoor {
  readonly host: string;
  readonly door: ConsentDoorKind;
  readonly name: string;
}

const CONSENT_DOOR_KINDS: readonly ConsentDoorKind[] = ['wc_ajax', 'admin_ajax', 'rest'];

export function isConsentDoor(value: unknown): value is ConsentDoor {
  if (typeof value !== 'object' || value === null) return false;
  const { host, door, name } = value as { host?: unknown; door?: unknown; name?: unknown };
  return typeof host === 'string' && host !== '' && typeof name === 'string' && name !== ''
    && typeof door === 'string' && (CONSENT_DOOR_KINDS as readonly string[]).includes(door);
}

/** A door as the owner reads it: `acme-pay/v1`, `wc-ajax=acme_x`, `admin-ajax action=acme_x`. */
export function consentDoorRoute(door: Pick<ConsentDoor, 'door' | 'name'>): string {
  return door.door === 'rest' ? door.name : door.door === 'wc_ajax' ? `wc-ajax=${door.name}` : `admin-ajax action=${door.name}`;
}

/** The code the reply route answers with when the door a `guard-door` yes sets could not be stored. */
export const CONSENT_DOOR_UNSAVED = 'door_unsaved';
