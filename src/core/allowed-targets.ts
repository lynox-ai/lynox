// === Allowed link targets ===
//
// The addresses an answer in this conversation may link to, so that the chat shows any other link
// or image as text. Three sources, each an address in the exact form it is fetched in
// (`fetchedForm`), never a host or a prefix:
//  - typed: in the words the owner typed in the thread (`ThreadStore.ownerTypedTexts`), read where
//    the set is served, not collected here;
//  - listed: a result entry of a search (`web_research`, or the provider's own search read from the
//    answer's result blocks), never the text of a result;
//  - read: the final address of a fetch a server answered with 2xx.
// Text in a report, a page, a mail or a tool result adds nothing.
//
// This set is a sink: it only feeds what the chat renders. It never adds to the read gate's record
// of search results (`SearchResultAddresses`), which stays as it was, reload included. It belongs to
// the conversation: the session, every agent it builds, every sub-agent and every workflow step of
// it share one holder, so what a child or step reads counts for the answer that cites it.

import { fetchedForm } from './search-result-addresses.js';
import { allowedTargetsKey } from './thread-store.js';

export type CollectedTargetSource = 'listed' | 'read';

/** Writes one target where the conversation keeps them; a throw loses only that target. */
export type AllowedTargetSink = (source: CollectedTargetSource, address: string) => void;

export class AllowedTargets {
  private readonly _seen = new Map<string, CollectedTargetSource>();

  /**
   * @param runId Set only for the holder of a run with no conversation (`runTargetSink`): the run
   *   whose set this is, so what the run saves (an artifact) can name the set it reads from.
   */
  constructor(private readonly _sink?: AllowedTargetSink | undefined, readonly runId?: string | undefined) {}

  /** Notes the result addresses of one search. */
  noteListed(addresses: readonly string[]): void {
    for (const raw of addresses) this._note('listed', raw);
  }

  /** Notes the final address of a fetch a server answered with 2xx. */
  noteRead(finalUrl: string): void {
    this._note('read', finalUrl);
  }

  /** Every target noted in this run of the conversation, with its source. */
  entries(): ReadonlyArray<{ address: string; source: CollectedTargetSource }> {
    return [...this._seen].map(([address, source]) => ({ address, source }));
  }

  private _note(source: CollectedTargetSource, raw: string): void {
    const address = fetchedForm(raw);
    if (address === null || !/^https?:$/.test(new URL(address).protocol)) return;
    if (this._seen.has(address)) return;
    this._seen.set(address, source);
    try {
      this._sink?.(source, address);
    } catch {
      // Not written: the set is smaller, and what it no longer holds renders as text.
    }
  }
}

/**
 * The sink of a conversation: each target is written under the conversation's key, then sent to
 * the live chat as an `allowed_target` event. Both are read when a target is noted, not when the
 * sink is built (the store and the key can change after it). A failed write still tells the live
 * chat; a failed event loses only the live link.
 */
export function conversationTargetSink(
  store: () => { addAllowedTarget(key: string, source: CollectedTargetSource, address: string): void } | null | undefined,
  key: () => string,
  emit: (event: { type: 'allowed_target'; address: string; source: CollectedTargetSource }) => unknown,
): AllowedTargetSink {
  return (source, address) => {
    try {
      store()?.addAllowedTarget(key(), source, address);
    } catch {
      // Not stored: after a reload the chat shows it as text.
    }
    void Promise.resolve().then(() => emit({ type: 'allowed_target', address, source })).catch(() => {});
  };
}

/**
 * The sink of a run with no conversation (a saved workflow started from the library, a schedule or
 * the API): each target is written under the run's own key, `run:<id>`. Nothing is sent live: no
 * chat watches the run. What the run saves and the thread it asks its questions in read this set.
 */
export function runTargetSink(
  store: () => { addAllowedTarget(key: string, source: CollectedTargetSource, address: string): void } | null | undefined,
  runId: string,
): AllowedTargetSink {
  return (source, address) => {
    store()?.addAllowedTarget(allowedTargetsKey({ run: runId }), source, address);
  };
}

/**
 * What a run with no chat recorded (`runTargetSink`), for the places that read it by the run's id:
 * an artifact the run saved and the thread it asked its questions in. Only a run that exists and
 * that no chat started: an unknown or empty id, or a run started from a chat (which records under
 * that chat's thread), reads the empty set, so an id never opens anyone else's set.
 */
export function headlessRunTargets(
  runId: string | undefined,
  originOf: (id: string) => string | null | undefined,
  recorded: (key: string) => Array<{ address: string; source: CollectedTargetSource }>,
): Array<{ address: string; source: CollectedTargetSource }> {
  if (runId === undefined || runId === '') return [];
  const origin = originOf(runId);
  if (origin === undefined || (origin !== null && origin !== '')) return [];
  return recorded(allowedTargetsKey({ run: runId }));
}

/** How far {@link workflowRunOfSpawnChild} climbs from a sub-agent to the step it was spawned from. */
const SPAWN_CHAIN_LIMIT = 16;

/** The part of a recorded run row that says where it was spawned from. */
export interface SpawnLink {
  readonly run_type: string;
  readonly session_id: string | null;
  readonly spawn_parent_id: string | null;
}

/**
 * The workflow run a sub-agent ran in: from the recorded run of a sub-agent, up its parents (a
 * sub-agent of a sub-agent shares its parent's set) to the workflow step it was spawned from, whose
 * row names its workflow run as both parent and session; then, for a step of a nested workflow
 * run, up that run's parent runs to the outermost one. A nested run shares its outer run's set,
 * which is kept under the outermost run's id. Read from the run history only, each row by its exact
 * id. `undefined` for anything else: a row that is not a sub-agent's, a parent that is missing or
 * of another kind, a step row whose two names disagree, a workflow run with no row, or a chain
 * longer than the limit. What the caller then reads is {@link headlessRunTargets} of that run.
 *
 * @param parentRunOf The parent run of a workflow run: `null` for a run with none, `undefined` for
 *   no such run.
 */
export function workflowRunOfSpawnChild(
  child: SpawnLink,
  runOf: (id: string) => SpawnLink | undefined,
  parentRunOf: (id: string) => string | null | undefined,
): string | undefined {
  let current = child;
  for (let hop = 0; hop < SPAWN_CHAIN_LIMIT; hop++) {
    if (current.run_type !== 'single') return undefined;
    const parentId = current.spawn_parent_id;
    if (parentId === null || parentId === '') return undefined;
    const parent = runOf(parentId);
    if (parent === undefined) return undefined;
    if (parent.run_type === 'pipeline_step') {
      const run = parent.spawn_parent_id;
      return run !== null && run !== '' && parent.session_id === run ? outermostRun(run, parentRunOf) : undefined;
    }
    current = parent;
  }
  return undefined;
}

/** The outermost workflow run above `runId`, each by its exact id; `undefined` when a link is missing. */
function outermostRun(runId: string, parentRunOf: (id: string) => string | null | undefined): string | undefined {
  let run = runId;
  for (let hop = 0; hop < SPAWN_CHAIN_LIMIT; hop++) {
    const parent = parentRunOf(run);
    if (parent === undefined) return undefined;
    if (parent === null || parent === '') return run;
    run = parent;
  }
  return undefined;
}

/**
 * The targets an artifact's own text names, of a set served with it: a reader of the artifact gets
 * no address of the run's set that the artifact does not show. An address is named when the text
 * holds it as recorded, or without the slash the recorded form ends in (`https://x.example/` is
 * written `https://x.example`). An HTML text writes `&` in an address as `&amp;`, which is read as
 * `&`. One written in another form is not found and renders as text.
 */
export function targetsNamedIn<T extends { address: string }>(text: string, targets: readonly T[]): T[] {
  const plain = text.replaceAll('&amp;', '&');
  return targets.filter((t) => plain.includes(t.address) || (t.address.endsWith('/') && plain.includes(t.address.slice(0, -1))));
}

/**
 * Whether an address may carry a vault value in the clear (a `secret:` ref resolved into it). With
 * a vault that cannot answer, it may: such an address is not noted. With no vault, nothing was resolved.
 */
export function mayHoldVaultValue(agent: { readonly secretStore?: { containsSecret?: (v: string) => boolean } | null | undefined }, address: string): boolean {
  const store = agent.secretStore;
  if (store === undefined || store === null) return false;
  if (typeof store.containsSecret !== 'function') return true;
  try {
    return store.containsSecret(address);
  } catch {
    return true;
  }
}

export type AllowedTargetSource = CollectedTargetSource | 'typed';

/** One allowed link target as the chat receives it. */
export interface AllowedTarget {
  readonly address: string;
  readonly source: AllowedTargetSource;
}

const TYPED_ADDRESS = /(?:https?:\/\/|www\.)[^\s<>"'`]+|(?<![\w@.-])[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}(?:\/[^\s<>"'`]*)?|[\w.+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+/gi;

/**
 * The addresses in words the owner typed, as a renderer's autolinker would link them: one with a
 * scheme as written, one without (`www.x.example`, `x.example/p`) with `http://` and `https://`, and a
 * mail address as `mailto:` only, never as `http://user@host`. Trailing punctuation is not part of it.
 */
export function typedTargets(texts: readonly string[]): AllowedTarget[] {
  const out = new Map<string, AllowedTarget>();
  const add = (raw: string): void => {
    const address = fetchedForm(raw);
    if (address !== null) out.set(address, { address, source: 'typed' });
  };
  for (const text of texts) {
    for (const m of text.matchAll(TYPED_ADDRESS)) {
      const found = m[0].replace(/[.,;:!?)\]}'"]+$/, '');
      if (/^https?:\/\//i.test(found)) add(found);
      else if (/^[^/]*@/.test(found) && !/^www\./i.test(found)) add(`mailto:${found}`);
      else { add(`http://${found}`); add(`https://${found}`); }
    }
  }
  return [...out.values()];
}

/** The allowed link targets of a conversation: what the owner typed, and what was recorded for it. */
export function allowedTargetsOf(typedTexts: readonly string[], recorded: ReadonlyArray<{ address: string; source: CollectedTargetSource }>): AllowedTarget[] {
  const out = new Map<string, AllowedTarget>();
  for (const t of typedTargets(typedTexts)) out.set(t.address, t);
  for (const r of recorded) if (!out.has(r.address)) out.set(r.address, { address: r.address, source: r.source });
  return [...out.values()];
}
