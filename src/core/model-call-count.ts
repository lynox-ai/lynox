/**
 * Counting a run's model requests for the run cap (`run-executor.ts`). Applied once, in
 * `createLLMClient`, to every client it returns, as the outermost layer (after `withWireRules`,
 * which replaces `finalMessage` on a forced stream).
 *
 * Two kinds of client:
 *  - A Claude-wire client (Anthropic, Vertex) is COUNTED: `create` (not streaming, see below)
 *    and `countTokens` from the call until their promise settles, `stream` from the call until its `done()` settles. The
 *    SDK's `MessageStream` starts its request when it is made and carries `#private` fields, so
 *    it is returned as it is, never behind a Proxy, and ended through `done().then(end, end)`,
 *    never `.finally` (a rejected `.finally` chain nobody holds would end the process). One
 *    consequence, taken on purpose: once `done()` is called the SDK no longer raises an
 *    unhandled rejection for a stream whose error nobody watches.
 *  - Every other client (the OpenAI-compatible adapter, the refusing client) is NOT counted:
 *    any request through it marks the run as uncountable for good, so that run keeps its slot
 *    as it did before the cap counted requests. Fail-closed: a request the count cannot see
 *    must not make a run look quiet.
 *
 * A `create` with `stream: true` settles when the response headers arrive, while the stream it
 * returns runs on; counted to its promise it would end too early. The SDK's own `stream()` makes
 * exactly that call, synchronously, from inside the `stream` method (`MessageStream.createMessage`),
 * and is counted until `done()`, so a streaming `create` made while a `stream` call is on the
 * stack passes uncounted. Any other streaming `create` marks the run: no caller in src makes one
 * today, and one added later must not slip through as counted.
 *
 * Methods are replaced in place on the client's own `messages` and `beta.messages` surfaces,
 * like `withWireRules` does, so a caller that holds the client or its surface reaches them. A
 * method on those surfaces this file does not know is wrapped to mark, not to count.
 */
import type Anthropic from '@anthropic-ai/sdk';
import { markModelCallsUncountable, startModelCall } from './run-group.js';

type Fn = (...args: unknown[]) => unknown;
type Surface = Record<string, unknown>;

const COUNTED = Symbol.for('lynox.modelCallsCounted');

/** Replace `surface[key]` with a Proxy that runs `around` instead, keeping what the original carries. */
function wrap(surface: Surface, key: string, around: (orig: Fn, thisArg: unknown, args: unknown[]) => unknown): void {
  const orig = surface[key];
  if (typeof orig !== 'function') return;
  surface[key] = new Proxy(orig as Fn, {
    apply(target, thisArg, args: unknown[]) {
      return around((...a: unknown[]) => Reflect.apply(target, thisArg, a), thisArg, args);
    },
  });
}

function isThenable(v: unknown): v is PromiseLike<unknown> {
  return typeof v === 'object' && v !== null && typeof (v as { then?: unknown }).then === 'function';
}

/** How many `stream` calls of a counted client are on the stack right now. */
let streamDepth = 0;

function asksForStream(args: unknown[]): boolean {
  const params = args[0];
  return typeof params === 'object' && params !== null && (params as { stream?: unknown }).stream === true;
}

/** A `create`: counted to its promise, or, when it streams, passed through or marking (see above). */
function countCreate(orig: Fn, args: unknown[]): unknown {
  if (asksForStream(args)) {
    if (streamDepth === 0) markModelCallsUncountable();
    return orig(...args);
  }
  return countPromise(orig, args);
}

/** Count a call whose result is a promise (or throws, synchronously or not). */
function countPromise(orig: Fn, args: unknown[]): unknown {
  const end = startModelCall();
  let result: unknown;
  try {
    result = orig(...args);
  } catch (err: unknown) {
    end();
    throw err;
  }
  if (isThenable(result)) result.then(end, end);
  else end();
  return result;
}

/** Count a stream from its call until its `done()` settles. A stream without one marks the run. */
function countStream(orig: Fn, args: unknown[]): unknown {
  const end = startModelCall();
  let s: unknown;
  streamDepth += 1;
  try {
    s = orig(...args);
  } catch (err: unknown) {
    end();
    throw err;
  } finally {
    streamDepth -= 1;
  }
  const done = typeof s === 'object' && s !== null ? (s as { done?: unknown }).done : undefined;
  if (typeof done === 'function') {
    const settled = (done as () => unknown).call(s);
    if (isThenable(settled)) {
      settled.then(end, end);
      return s;
    }
  }
  end();
  markModelCallsUncountable();
  return s;
}

/** Every function on `surface`, own or inherited (SDK resources keep their methods on the prototype). */
function functionKeys(surface: Surface): string[] {
  const keys = new Set<string>();
  for (let o: object | null = surface; o !== null && o !== Object.prototype; o = Object.getPrototypeOf(o)) {
    for (const k of Object.getOwnPropertyNames(o)) {
      if (k === 'constructor') continue;
      const d = Object.getOwnPropertyDescriptor(o, k);
      if (d !== undefined && typeof d.value === 'function') keys.add(k);
    }
  }
  return [...keys];
}

function markAll(surface: Surface | undefined): void {
  if (surface === undefined) return;
  for (const k of functionKeys(surface)) {
    wrap(surface, k, (orig, _this, args) => {
      markModelCallsUncountable();
      return orig(...args);
    });
  }
  const batches = surface['batches'];
  if (typeof batches === 'object' && batches !== null) markAll(batches as Surface);
}

function countSurface(surface: Surface | undefined): void {
  if (surface === undefined) return;
  for (const k of functionKeys(surface)) {
    if (k === 'create') wrap(surface, k, (orig, _this, args) => countCreate(orig, args));
    else if (k === 'countTokens') wrap(surface, k, (orig, _this, args) => countPromise(orig, args));
    else if (k === 'stream') wrap(surface, k, (orig, _this, args) => countStream(orig, args));
    else wrap(surface, k, (orig, _this, args) => { markModelCallsUncountable(); return orig(...args); });
  }
  // Batches are not a chat run's requests; one sent from inside a run marks it.
  const batches = surface['batches'];
  if (typeof batches === 'object' && batches !== null) markAll(batches as Surface);
}

function surfacesOf(client: Anthropic): Array<Surface | undefined> {
  const c = client as unknown as { messages?: Surface; beta?: { messages?: Surface } };
  // The refusing client shares one object for both surfaces: wrap it once.
  const own = c.messages;
  const beta = c.beta?.messages;
  return beta === own ? [own] : [own, beta];
}

function once(client: Anthropic, apply: () => void): Anthropic {
  const holder = client as unknown as Record<symbol, unknown>;
  if (holder[COUNTED] === true) return client;
  apply();
  Object.defineProperty(client, COUNTED, { value: true, enumerable: false });
  return client;
}

/** A Claude-wire client: count its requests in the run that makes them. */
export function countModelCalls(client: Anthropic): Anthropic {
  return once(client, () => { for (const s of surfacesOf(client)) countSurface(s); });
}

/** A client whose requests are not counted: any request through it marks its run uncountable. */
export function markModelCallsOnUse(client: Anthropic): Anthropic {
  return once(client, () => { for (const s of surfacesOf(client)) markAll(s); });
}
