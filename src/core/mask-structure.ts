/**
 * A parsed JSON value with every string, object key and number passed through `mask`, for a
 * document that leaves the instance (the thread debug export).
 *
 * Masking the serialized document as one string would let a value match the document's own
 * syntax (`":`, a trailing backslash, `,"runs":`) and break it. Walking the parsed value keeps the
 * document whole and hands `mask` each text unescaped, so a value holding a quote, a newline or a
 * tab is found as it was stored.
 *
 * - A string becomes `mask(string)`.
 * - A number whose decimal form `mask` changes becomes that masked text, a string.
 * - An object key becomes `mask(key)`. When that name is already taken in the same object (two
 *   keys masked to the same text, or a masked key meeting an existing one), the later key gets
 *   `#2`, `#3`, … appended, so no branch overwrites another.
 * - Keys are written as own data properties, so a key named `__proto__` stays a key of the object
 *   with its value, as `JSON.parse` read it.
 * - `true`, `false` and `null` stay as they are.
 */
export function maskStructure(value: unknown, mask: (text: string) => string): unknown {
  // One answer per distinct text: keys, roles and timestamps repeat across a whole thread, and
  // `mask` gives the same text the same answer.
  const seen = new Map<string, string>();
  const once = (text: string): string => {
    let masked = seen.get(text);
    if (masked === undefined) { masked = mask(text); seen.set(text, masked); }
    return masked;
  };
  return walk(value, once);
}

function walk(value: unknown, mask: (text: string) => string): unknown {
  if (typeof value === 'string') return mask(value);
  if (typeof value === 'number') {
    const text = String(value);
    const masked = mask(text);
    return masked === text ? value : masked;
  }
  if (Array.isArray(value)) return value.map((item: unknown) => walk(item, mask));
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      const masked = mask(key);
      let name = masked;
      for (let n = 2; Object.prototype.hasOwnProperty.call(out, name); n++) name = `${masked}#${String(n)}`;
      Object.defineProperty(out, name, {
        value: walk((value as Record<string, unknown>)[key], mask),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  }
  return value;
}
